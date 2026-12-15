#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Persistent xdg-desktop-portal ScreenCast + PipeWire frame grabber for Wayland.

Speaks line-delimited JSON (NDJSON) over stdin/stdout so Electron can:
  1. Prompt the native Wayland/KDE ScreenCast picker ONCE (on explicit user request),
  2. Keep the ScreenCast D-Bus session alive (supporting persist_mode=2 restore tokens),
  3. Grab fresh PNG frames on demand from PipeWire with 0% idle CPU and zero extra popups,
  4. Automatically close the ScreenCast session on idle timeout or parent EOF.
"""

import json
import os
import secrets
import select
import sys
import threading
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gio, GLib, Gst

PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop"
PORTAL_OBJ_PATH = "/org/freedesktop/portal/desktop"
SCREENCAST_IFACE = "org.freedesktop.portal.ScreenCast"
REQUEST_IFACE = "org.freedesktop.portal.Request"
SESSION_IFACE = "org.freedesktop.portal.Session"

DEFAULT_IDLE_TIMEOUT_SEC = 15 * 60


def write_msg(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class PortalScreenCastDaemon:
    def __init__(self, idle_timeout_sec=DEFAULT_IDLE_TIMEOUT_SEC):
        Gst.init(None)
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.sender_token = self.bus.get_unique_name().lstrip(":").replace(".", "_")
        self.session_handle = None
        self.streams = []
        self.restore_token = ""
        self.idle_timeout_sec = max(60, int(idle_timeout_sec))
        self.last_activity = time.monotonic()

    def _new_token(self, prefix):
        return f"{prefix}_{secrets.token_hex(8)}"

    def _request_path(self, token):
        return f"/org/freedesktop/portal/desktop/request/{self.sender_token}/{token}"

    def _call_portal_request(self, method_name, params_variant, timeout_sec=120):
        """Invoke an xdg-desktop-portal Request-returning method and await its Response signal."""
        # Extract handle_token from options dict (last argument in ScreenCast calls).
        n_children = params_variant.n_children()
        options_dict = params_variant.get_child_value(n_children - 1)
        token_v = options_dict.lookup_value("handle_token", GLib.VariantType.new("s"))
        token = token_v.get_string() if token_v else self._new_token("req")
        expected_path = self._request_path(token)

        loop = GLib.MainLoop()
        result = {"done": False, "response": 2, "results": {}, "timed_out": False}
        sub_id = None

        def on_response(_conn, _sender, _obj_path, _iface, _signal, parameters):
            resp_code = parameters.get_child_value(0).get_uint32()
            res_dict = parameters.get_child_value(1).unpack()
            result["response"] = resp_code
            result["results"] = res_dict
            result["done"] = True
            if loop.is_running():
                loop.quit()

        sub_id = self.bus.signal_subscribe(
            PORTAL_BUS_NAME,
            REQUEST_IFACE,
            "Response",
            expected_path,
            None,
            Gio.DBusSignalFlags.NO_MATCH_RULE,
            on_response,
        )

        # Also subscribe without fixed object path in case the portal returns a non-standard handle path.
        actual_path = expected_path
        fallback_sub_id = None
        timeout_id = None
        try:
            reply = self.bus.call_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJ_PATH,
                SCREENCAST_IFACE,
                method_name,
                params_variant,
                GLib.VariantType.new("(o)"),
                Gio.DBusCallFlags.NONE,
                30_000,
                None,
            )
            actual_path = reply.get_child_value(0).get_string()
            if actual_path != expected_path:
                fallback_sub_id = self.bus.signal_subscribe(
                    PORTAL_BUS_NAME,
                    REQUEST_IFACE,
                    "Response",
                    actual_path,
                    None,
                    Gio.DBusSignalFlags.NO_MATCH_RULE,
                    on_response,
                )

            if not result["done"]:
                def on_timeout():
                    result["timed_out"] = True
                    if loop.is_running():
                        loop.quit()
                    return False

                timeout_id = GLib.timeout_add_seconds(timeout_sec, on_timeout)
                loop.run()
        finally:
            if timeout_id is not None:
                GLib.source_remove(timeout_id)
            if sub_id is not None:
                self.bus.signal_unsubscribe(sub_id)
            if fallback_sub_id is not None:
                self.bus.signal_unsubscribe(fallback_sub_id)

        if result["timed_out"]:
            raise TimeoutError(f"Portal {method_name} timed out")
        return result["response"], result["results"]

    def close_session(self):
        handle = self.session_handle
        self.session_handle = None
        self.streams = []
        if not handle:
            return
        try:
            self.bus.call_sync(
                PORTAL_BUS_NAME,
                handle,
                SESSION_IFACE,
                "Close",
                None,
                None,
                Gio.DBusCallFlags.NONE,
                3_000,
                None,
            )
        except Exception:
            pass

    def start_session(self, restore_token="", source_types=3, multiple=False, persist_mode=2):
        self.close_session()
        self.last_activity = time.monotonic()

        # 1. CreateSession
        create_token = self._new_token("create")
        session_token = self._new_token("session")
        create_opts = {
            "handle_token": GLib.Variant("s", create_token),
            "session_handle_token": GLib.Variant("s", session_token),
        }
        code, res = self._call_portal_request(
            "CreateSession",
            GLib.Variant("(a{sv})", (create_opts,)),
            timeout_sec=15,
        )
        if code != 0 or not res.get("session_handle"):
            return {"ok": False, "canceled": code == 1, "error": f"CreateSession failed (code={code})"}

        session_handle = str(res["session_handle"])
        self.session_handle = session_handle

        # 2. SelectSources
        select_token = self._new_token("select")
        select_opts = {
            "handle_token": GLib.Variant("s", select_token),
            "types": GLib.Variant("u", int(source_types)),
            "multiple": GLib.Variant("b", bool(multiple)),
            "cursor_mode": GLib.Variant("u", 2),  # 2 = Embedded cursor
            "persist_mode": GLib.Variant("u", int(persist_mode)),
        }
        if isinstance(restore_token, str) and restore_token.strip():
            select_opts["restore_token"] = GLib.Variant("s", restore_token.strip())

        code, _ = self._call_portal_request(
            "SelectSources",
            GLib.Variant("(oa{sv})", (session_handle, select_opts)),
            timeout_sec=30,
        )
        if code != 0:
            self.close_session()
            return {"ok": False, "canceled": code == 1, "error": f"SelectSources failed (code={code})"}

        # 3. Start (shows native KDE/Wayland picker if not restored via token)
        start_token = self._new_token("start")
        start_opts = {
            "handle_token": GLib.Variant("s", start_token),
        }
        code, start_res = self._call_portal_request(
            "Start",
            GLib.Variant("(osa{sv})", (session_handle, "", start_opts)),
            timeout_sec=120,
        )
        if code != 0:
            self.close_session()
            return {"ok": False, "canceled": code == 1, "error": "User canceled screen share" if code == 1 else f"Start failed (code={code})"}

        raw_streams = start_res.get("streams") or []
        parsed_streams = []
        for item in raw_streams:
            if not isinstance(item, (tuple, list)) or len(item) < 2:
                continue
            node_id = int(item[0])
            props = item[1] if isinstance(item[1], dict) else {}
            size = props.get("size")
            width = int(size[0]) if isinstance(size, (tuple, list)) and len(size) >= 2 else 0
            height = int(size[1]) if isinstance(size, (tuple, list)) and len(size) >= 2 else 0
            source_type = int(props.get("source_type", 0))
            parsed_streams.append({
                "node_id": node_id,
                "source_type": source_type,  # 1 = monitor, 2 = window, 4 = virtual
                "width": width,
                "height": height,
            })

        if not parsed_streams:
            self.close_session()
            return {"ok": False, "canceled": False, "error": "No streams returned by ScreenCast portal"}

        self.streams = parsed_streams
        self.restore_token = str(start_res.get("restore_token") or "")
        self.last_activity = time.monotonic()
        return {
            "ok": True,
            "streams": parsed_streams,
            "restore_token": self.restore_token,
        }

    def _open_pipewire_fd(self):
        if not self.session_handle:
            raise RuntimeError("No active ScreenCast session")
        reply, fd_list = self.bus.call_with_unix_fd_list_sync(
            PORTAL_BUS_NAME,
            self.session_handle,
            SCREENCAST_IFACE,
            "OpenPipeWireRemote",
            GLib.Variant("(oa{sv})", (self.session_handle, {})),
            GLib.VariantType.new("(h)"),
            Gio.DBusCallFlags.NONE,
            10_000,
            None,
            None,
        )
        fd_index = reply.get_child_value(0).get_handle()
        if fd_list is None:
            raise RuntimeError("Portal returned no PipeWire file descriptor")
        return fd_list.get(fd_index)

    def grab_frame(self, out_path, node_id=None, max_edge=2560, timeout_sec=5.0):
        self.last_activity = time.monotonic()
        if not self.session_handle or not self.streams:
            return {"ok": False, "session_closed": True, "error": "No active ScreenCast session"}

        target_node = int(node_id) if node_id else int(self.streams[0]["node_id"])
        pw_fd = -1
        pipeline = None
        try:
            pw_fd = self._open_pipewire_fd()
            # Prefer standard SHM video/x-raw negotiation so KWin delivers CPU-readable frames
            # cleanly without DMA-BUF / EGL importer issues inside headless GStreamer.
            pipeline = Gst.Pipeline.new("gemini-grab")
            src = Gst.ElementFactory.make("pipewiresrc", "src")
            caps_raw = Gst.ElementFactory.make("capsfilter", "caps_raw")
            convert = Gst.ElementFactory.make("videoconvert", "convert")
            pngenc = Gst.ElementFactory.make("pngenc", "pngenc")
            sink = Gst.ElementFactory.make("appsink", "sink")
            if not all([src, caps_raw, convert, pngenc, sink]):
                raise RuntimeError("Required GStreamer elements missing (pipewiresrc/videoconvert/pngenc/appsink)")

            src.set_property("fd", pw_fd)
            # Use path (numeric node_id string) which works across all PipeWire 0.3/1.x versions.
            src.set_property("path", str(target_node))
            src.set_property("do-timestamp", True)
            caps_raw.set_property("caps", Gst.Caps.from_string("video/x-raw"))
            pngenc.set_property("compression-level", 3)
            sink.set_property("emit-signals", False)
            sink.set_property("sync", False)
            sink.set_property("max-buffers", 1)
            sink.set_property("drop", True)

            for el in (src, caps_raw, convert, pngenc, sink):
                pipeline.add(el)
            if not (src.link(caps_raw) and caps_raw.link(convert) and convert.link(pngenc) and pngenc.link(sink)):
                raise RuntimeError("Failed to link GStreamer pipeline")

            ret = pipeline.set_state(Gst.State.PLAYING)
            if ret == Gst.StateChangeReturn.FAILURE:
                raise RuntimeError("Failed to start PipeWire capture pipeline")

            deadline = time.monotonic() + float(timeout_sec)
            png_bytes = None
            bus = pipeline.get_bus()

            while time.monotonic() < deadline:
                msg = bus.timed_pop_filtered(
                    0,
                    Gst.MessageType.ERROR | Gst.MessageType.EOS,
                )
                if msg is not None:
                    if msg.type == Gst.MessageType.ERROR:
                        err, _dbg = msg.parse_error()
                        raise RuntimeError(f"PipeWire stream error: {err.message}")
                    if msg.type == Gst.MessageType.EOS:
                        raise RuntimeError("PipeWire stream ended (shared window may have closed)")

                remaining_ns = max(50_000_000, int((deadline - time.monotonic()) * 1e9))
                pull_ns = min(remaining_ns, 500_000_000)
                sample = sink.emit("try-pull-sample", pull_ns)
                if sample is None:
                    continue
                buf = sample.get_buffer()
                if buf is None:
                    continue
                ok_map, map_info = buf.map(Gst.MapFlags.READ)
                if ok_map:
                    try:
                        if map_info.size > 64:
                            png_bytes = bytes(map_info.data)
                            break
                    finally:
                        buf.unmap(map_info)

            if not png_bytes:
                return {"ok": False, "session_closed": False, "error": "Timed out waiting for PipeWire frame"}

            tmp_out = f"{out_path}.tmp"
            with open(tmp_out, "wb") as f:
                f.write(png_bytes)
            os.replace(tmp_out, out_path)
            self.last_activity = time.monotonic()
            return {"ok": True, "path": out_path, "bytes": len(png_bytes), "node_id": target_node}
        except Exception as exc:
            err_msg = str(exc)
            session_closed = (
                "No active ScreenCast session" in err_msg
                or "stream ended" in err_msg
                or "UnknownObject" in err_msg
                or "No such object" in err_msg
            )
            if session_closed:
                self.close_session()
            return {"ok": False, "session_closed": session_closed, "error": err_msg}
        finally:
            if pipeline is not None:
                try:
                    pipeline.set_state(Gst.State.NULL)
                except Exception:
                    pass
            if pw_fd >= 0:
                try:
                    os.close(pw_fd)
                except OSError:
                    pass

    def handle_command(self, req):
        cmd = str(req.get("cmd") or "").strip().lower()
        if cmd == "ping":
            return {
                "ok": True,
                "active": bool(self.session_handle and self.streams),
                "streams": self.streams,
            }
        if cmd == "start":
            return self.start_session(
                restore_token=req.get("restore_token") or "",
                source_types=req.get("source_types", 3),
                multiple=bool(req.get("multiple", False)),
                persist_mode=req.get("persist_mode", 2),
            )
        if cmd == "grab":
            out_path = str(req.get("out_path") or "").strip()
            if not out_path:
                return {"ok": False, "error": "out_path is required"}
            return self.grab_frame(
                out_path=out_path,
                node_id=req.get("node_id"),
                max_edge=req.get("max_edge", 2560),
                timeout_sec=req.get("timeout_sec", 5.0),
            )
        if cmd == "stop":
            self.close_session()
            return {"ok": True}
        return {"ok": False, "error": f"Unknown command: {cmd}"}

    def run(self):
        stdin_fd = sys.stdin.fileno()
        try:
            while True:
                if self.session_handle and (time.monotonic() - self.last_activity) > self.idle_timeout_sec:
                    self.close_session()
                ready, _, _ = select.select([stdin_fd], [], [], 5.0)
                if not ready:
                    continue
                line = sys.stdin.readline()
                if not line:
                    break
                line = line.strip()
                if not line:
                    continue
                req_id = None
                try:
                    req = json.loads(line)
                    req_id = req.get("id")
                    resp = self.handle_command(req)
                except Exception as exc:
                    resp = {"ok": False, "error": str(exc)}
                if req_id is not None:
                    resp["id"] = req_id
                write_msg(resp)
                if isinstance(req, dict) and str(req.get("cmd") or "").strip().lower() == "quit":
                    break
        finally:
            self.close_session()


def main():
    if "--check" in sys.argv:
        Gst.init(None)
        missing = [
            name for name in ("pipewiresrc", "capsfilter", "videoconvert", "pngenc", "appsink")
            if Gst.ElementFactory.find(name) is None
        ]
        if missing:
            sys.stderr.write(f"Missing GStreamer plugins: {', '.join(missing)}\n")
            sys.exit(1)
        write_msg({"ok": True})
        return
    daemon = PortalScreenCastDaemon()
    daemon.run()


if __name__ == "__main__":
    main()
