# SPDX-License-Identifier: MIT
"""One portal session per process. Only encode frames on explicit requests."""

import base64
import json
import os
import sys
import time

import gi

gi.require_version('Gst', '1.0')
gi.require_version('GstVideo', '1.0')
from gi.repository import Gio, GLib, Gst, GstVideo

DEST = 'org.freedesktop.portal.Desktop'
ROOT = '/org/freedesktop/portal/desktop'
CAST = 'org.freedesktop.portal.ScreenCast'
SESSION = 'org.freedesktop.portal.Session'
REQUIRED_ELEMENTS = ('pipewiresrc', 'capsfilter', 'fakesink', 'videoconvert', 'videoscale', 'pngenc')


class MissingDependencyError(RuntimeError):
    """A required GStreamer plugin element is not installed."""


def check_required_elements():
    missing = [name for name in REQUIRED_ELEMENTS if Gst.ElementFactory.find(name) is None]
    if missing:
        raise MissingDependencyError(f"Missing GStreamer plugin element(s): {', '.join(missing)}")


_active_loops = []
_cancelled = False


def _cancel_active_loops():
    global _cancelled
    _cancelled = True
    for active_loop in list(_active_loops):
        active_loop.quit()
    return False


def _set_bus_flushing(pipeline, flushing):
    if pipeline is None:
        return
    bus = pipeline.get_bus()
    if bus is not None:
        bus.set_flushing(flushing)


def request(bus, method, signature, *args, **options):
    if _cancelled:
        raise SystemExit(0)
    token = 'gemini_' + os.urandom(12).hex()
    options['handle_token'] = GLib.Variant('s', token)
    sender = bus.get_unique_name()[1:].replace('.', '_')
    path = f'{ROOT}/request/{sender}/{token}'
    loop = GLib.MainLoop()
    response = []

    def receive(_bus, _sender, _path, _iface, _signal, params):
        response.extend(params.unpack())
        loop.quit()

    subscription = bus.signal_subscribe(DEST, 'org.freedesktop.portal.Request', 'Response',
                                        path, None, Gio.DBusSignalFlags.NONE, receive)
    _active_loops.append(loop)
    try:
        bus.call_sync(DEST, ROOT, CAST, method, GLib.Variant(signature, (*args, options)),
                      None, Gio.DBusCallFlags.NONE, 10000, None)
        if not _cancelled and not response:
            loop.run()
    finally:
        try:
            _active_loops.remove(loop)
        except ValueError:
            pass
        bus.signal_unsubscribe(subscription)
    if _cancelled or not response:
        raise SystemExit(0)
    code, result = response
    if code == 1:
        raise SystemExit(0)
    if code:
        raise RuntimeError(f'{method} failed ({code})')
    return result


class StartFailed(RuntimeError):
    """The pipeline failed before it produced a frame."""


class ImportFailed(StartFailed):
    """The first DMA-BUF could not be converted to a preview."""


def dmabuf_formats(caps):
    # glupload can advertise a list of modifiers in a single structure.
    caps = caps.normalize()
    formats = Gst.Caps.new_empty()
    linear = []
    amd_tiled = set()
    for i in range(caps.get_size()):
        drm = caps.get_structure(i).get_string('drm-format')
        if not drm:
            continue
        fourcc, modifier = GstVideo.video_dma_drm_fourcc_from_string(drm)
        if not modifier:
            linear.append((fourcc, i))
            continue
        if modifier >> 56 == 0x02:  # DRM_FORMAT_MOD_VENDOR_AMD
            # pipewiresrc can lose the auxiliary DCC plane needed by EGL.
            if modifier & (1 << 13):  # AMD_FMT_MOD_DCC_SHIFT
                continue
            amd_tiled.add(fourcc)
        formats.append(caps.copy_nth(i))
    for fourcc, i in linear:
        if fourcc not in amd_tiled:
            formats.append(caps.copy_nth(i))
    return formats.simplify()


def probe_dmabuf():
    # Ask the actual importer, with a GL context, which modifiers it can read.
    # The static DMA_DRM template alone gives pipewiresrc no modifiers to offer.
    pipeline = None
    try:
        if not hasattr(GstVideo, 'video_dma_drm_fourcc_from_string'):
            raise StartFailed('GStreamer lacks DMA_DRM support')
        pipeline = Gst.parse_launch(
            'appsrc name=input format=time ! glupload ! glcolorconvert ! '
            'video/x-raw(memory:GLMemory),format=RGBA ! '
            'appsink name=output sync=false async=false enable-last-sample=false')
        if pipeline.set_state(Gst.State.READY) == Gst.StateChangeReturn.FAILURE:
            raise StartFailed('Cannot initialize GStreamer GL')
        pad = pipeline.get_by_name('input').get_static_pad('src')
        caps = pad.peer_query_caps(Gst.Caps.from_string('video/x-raw(memory:DMABuf),format=DMA_DRM'))
        formats = dmabuf_formats(caps)
        if formats.is_empty():
            raise StartFailed('No importable DRM formats')
        _set_bus_flushing(pipeline, True)
        return pipeline, formats
    except (GLib.Error, StartFailed) as error:
        if pipeline is not None:
            _set_bus_flushing(pipeline, True)
            pipeline.set_state(Gst.State.NULL)
        print(f'DMA-BUF unavailable: {error}. Using system memory.', file=sys.stderr)
        return None, Gst.Caps.new_empty()


def check_linear_frame(sample):
    # A one-byte PipeWire placeholder can send glupload into an unsafe CPU copy.
    caps = sample.get_caps().get_structure(0)
    fourcc, modifier = GstVideo.video_dma_drm_fourcc_from_string(caps.get_string('drm-format'))
    if modifier:
        return
    buf = sample.get_buffer()
    meta = GstVideo.buffer_get_video_meta(buf)
    info = GstVideo.VideoInfo.new()
    fmt = GstVideo.video_dma_drm_fourcc_to_format(fourcc)
    width, height = caps.get_value('width'), caps.get_value('height')
    if fmt == GstVideo.VideoFormat.UNKNOWN or not info.set_format(fmt, width, height):
        raise ImportFailed('Unknown linear DMA-BUF layout')
    if meta and (meta.n_planes != info.finfo.n_planes or meta.width != width or meta.height != height):
        raise ImportFailed('Inconsistent linear DMA-BUF layout')
    for i in range(info.finfo.n_planes):
        end = info.offset[i + 1] if i + 1 < info.finfo.n_planes else info.size
        rows = (end - info.offset[i]) // info.stride[i]
        stride = meta.stride[i] if meta else info.stride[i]
        offset = meta.offset[i] if meta else info.offset[i]
        # glupload requires each plane to fit in one memory block.
        if stride < info.stride[i]:
            raise ImportFailed(f'Invalid linear DMA-BUF stride {stride}')
        found, _, blocks, _ = buf.find_memory(offset, stride * rows)
        if not found or blocks != 1:
            raise ImportFailed(f'Incomplete linear DMA-BUF plane {i} (size={buf.get_size()})')


def import_frame(importer, sample):
    check_linear_frame(sample)
    bus = importer.get_bus() if importer is not None else None
    if bus is not None:
        bus.set_flushing(False)
    try:
        if importer.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise StartFailed('Cannot start DMA-BUF import')
        if importer.get_by_name('input').emit('push-sample', sample) == Gst.FlowReturn.OK:
            frame = importer.get_by_name('output').emit('try-pull-sample', 4 * Gst.SECOND)
            if frame is not None:
                return frame
        error = bus.pop_filtered(Gst.MessageType.ERROR) if bus is not None else None
        reason = error.parse_error()[0] if error else sample.get_caps().to_string()
        raise ImportFailed(f'DMA-BUF import failed: {reason}')
    finally:
        if bus is not None:
            bus.set_flushing(True)


def capture_caps(formats):
    try:
        fps = int(os.environ.get('GEMINI_SCREEN_CAPTURE_MAX_FPS', '5'))
    except ValueError:
        fps = 5
    if not 0 <= fps <= 2**31 - 1:
        fps = 5
    if not fps:
        return formats
    # Offer an unconstrained alternative in the same negotiation. Some fixed-rate
    # producers destroy their node if the initial format negotiation fails.
    rate = Gst.Caps.from_string(f'video/x-raw(ANY),framerate=0/1,max-framerate={fps}/1')
    limited = formats.intersect_full(rate, Gst.CapsIntersectMode.FIRST)
    limited.append(formats.copy())
    return limited


def select_source(bus, session):
    request(bus, 'SelectSources', '(oa{sv})', session,
            types=GLib.Variant('u', 3), multiple=GLib.Variant('b', False))
    streams = request(bus, 'Start', '(osa{sv})', session, '')['streams']
    if len(streams) != 1:
        raise RuntimeError('Expected exactly one portal source')
    node, props = streams[0]
    return node, props.get('source_type', 0)


def stream_once(bus, session, node, kind, caps, importer):
    reply, fds = bus.call_with_unix_fd_list_sync(
        DEST, ROOT, CAST, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (session, {})),
        None, Gio.DBusCallFlags.NONE, 10000, None, None)
    fd = fds.get(reply.unpack()[0])
    try:
        pipeline = Gst.parse_launch(f'pipewiresrc fd={fd} path={node} ! capsfilter name=formats ! '
                                    'fakesink name=latest sync=false enable-last-sample=true')
        pipeline.get_by_name('formats').set_property('caps', caps)
        # After reconnecting, timestamps may still refer to the original stream.
        # Consume frames as they arrive instead of waiting for a playback clock.
        pipeline.use_clock(None)
        serve(pipeline, kind, importer=importer)
    finally:
        os.close(fd)


def _release_importer(importer):
    if importer is not None:
        _set_bus_flushing(importer, True)
        importer.set_state(Gst.State.NULL)


def stream_selected(bus, session, node, kind):
    importer, formats = probe_dmabuf()
    raw = Gst.Caps.from_string('video/x-raw')
    formats.append(raw.copy())
    caps = capture_caps(formats)
    try:
        # Only reopen the PipeWire remote. The portal selection stays valid.
        for attempt in (caps, formats):
            try:
                return stream_once(bus, session, node, kind, attempt, importer)
            except StartFailed as error:
                if attempt is not formats and not isinstance(error, ImportFailed):
                    print(f'{error}. Retrying without a frame rate limit.', file=sys.stderr)
                    continue
                if importer is None:
                    raise
                print(f'{error}. Retrying with system memory.', file=sys.stderr)
                break
    finally:
        _release_importer(importer)
    stream_once(bus, session, node, kind, raw, None)


def png(sample, limit, importer):
    # Keep the latest PipeWire buffer untouched until a preview or send request.
    deadline = time.monotonic_ns() + 4 * Gst.SECOND
    if sample.get_caps().get_features(0).contains('memory:DMABuf'):
        sample = import_frame(importer, sample)
    caps = sample.get_caps().get_structure(0)
    width, height = caps.get_value('width'), caps.get_value('height')
    scale = min(1, limit / max(width, height))
    target = Gst.Caps.from_string(f'image/png,width={max(1, round(width * scale))},'
                                  f'height={max(1, round(height * scale))}')
    encoded = GstVideo.video_convert_sample(sample, target, max(0, deadline - time.monotonic_ns()))
    buf = encoded.get_buffer()
    return 'data:image/png;base64,' + base64.b64encode(buf.extract_dup(0, buf.get_size())).decode('ascii')


def serve(pipeline, kind, timeout_ms=3000, importer=None):
    loop = GLib.MainLoop()
    sink = pipeline.get_by_name('latest')
    bus = pipeline.get_bus()
    bus.add_signal_watch()
    bus.connect('message::eos', lambda *_: loop.quit())
    failure = StartFailed('No initial PipeWire frame')

    def pipeline_error(_bus, message):
        nonlocal failure
        failure = StartFailed(str(message.parse_error()[0]))
        if started:
            print(failure, file=sys.stderr)
        loop.quit()

    bus.connect('message::error', pipeline_error)
    sources = []
    started = False
    cancelled = False
    stdin_fd = sys.stdin.fileno()
    stdin_buf = bytearray()
    was_blocking = None
    try:
        was_blocking = os.get_blocking(stdin_fd)
        os.set_blocking(stdin_fd, False)
    except OSError:
        was_blocking = None

    def emit(sample, limit):
        print(json.dumps({'kind': kind, 'png': png(sample, limit, importer)}), flush=True)

    def read_command(_source, condition):
        nonlocal cancelled
        eof = False
        while True:
            try:
                chunk = os.read(stdin_fd, 4096)
            except BlockingIOError:
                break
            except OSError:
                eof = True
                break
            if not chunk:
                eof = True
                break
            stdin_buf.extend(chunk)

        while b'\n' in stdin_buf:
            idx = stdin_buf.index(b'\n')
            line = bytes(stdin_buf[:idx + 1])
            del stdin_buf[:idx + 1]
            if line != b'frame\n':
                cancelled = True
                loop.quit()
                return False
            try:
                emit(sink.get_property('last-sample'), 2560)
            except Exception as error:
                print(error, file=sys.stderr)
                loop.quit()
                return False

        if eof or (condition & GLib.IO_HUP) or len(stdin_buf) > 64:
            cancelled = True
            loop.quit()
            return False
        return True

    def first_frame():
        nonlocal started, failure, importer
        sample = sink.get_property('last-sample')
        if sample is None:
            return True
        is_dmabuf = sample.get_caps().get_features(0).contains('memory:DMABuf')
        try:
            emit(sample, 320)
            started = True
            if importer is not None and not is_dmabuf:
                # Stream negotiated system memory; release unused GL importer immediately.
                _release_importer(importer)
                importer = None
        except Exception as error:
            if is_dmabuf:
                failure = ImportFailed(str(error))
            else:
                failure = StartFailed(str(error))
            loop.quit()
        return False

    def deadline():
        if not started:
            loop.quit()
        return False

    _active_loops.append(loop)
    try:
        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise StartFailed('Cannot start PipeWire capture')
        sources.append(GLib.io_add_watch(stdin_fd, GLib.PRIORITY_DEFAULT,
                                         GLib.IO_IN | GLib.IO_HUP, read_command))
        sources.append(GLib.timeout_add(50, first_frame))
        sources.append(GLib.timeout_add(timeout_ms, deadline))
        if not _cancelled:
            loop.run()
        if not started and not cancelled and not _cancelled:
            raise failure
    finally:
        try:
            _active_loops.remove(loop)
        except ValueError:
            pass
        for source_id in sources:
            source = loop.get_context().find_source_by_id(source_id)
            if source:
                source.destroy()
        if was_blocking is not None:
            try:
                os.set_blocking(stdin_fd, was_blocking)
            except OSError:
                pass
        pipeline.set_state(Gst.State.NULL)
        bus.remove_signal_watch()


def _fd_is_inheritable(fd):
    try:
        return os.get_inheritable(fd)
    except OSError:
        return False


def close_inherited_fds(min_fd=3, keep_fds=None):
    """Close non-standard FDs inherited without FD_CLOEXEC from the parent process."""
    if min_fd < 3:
        min_fd = 3
    keep = set(keep_fds or ())
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            keep.add(stream.fileno())
        except Exception:
            pass

    closed = 0
    try:
        entries = os.listdir('/proc/self/fd')
    except OSError:
        entries = None

    if entries is not None:
        for name in entries:
            try:
                fd = int(name)
            except ValueError:
                continue
            if fd < min_fd or fd in keep:
                continue
            if _fd_is_inheritable(fd):
                try:
                    os.close(fd)
                    closed += 1
                except OSError:
                    pass
        return closed

    max_fd = 4096
    try:
        import resource
        soft, _ = resource.getrlimit(resource.RLIMIT_NOFILE)
        if soft > 0:
            max_fd = min(soft, 65536)
    except Exception:
        pass
    for fd in range(min_fd, max_fd):
        if fd in keep:
            continue
        if _fd_is_inheritable(fd):
            try:
                os.close(fd)
                closed += 1
            except OSError:
                pass
    return closed


def main():
    close_inherited_fds()
    global _cancelled
    _cancelled = False
    Gst.init(None)
    try:
        check_required_elements()
    except MissingDependencyError as error:
        print(f'missing-dependency: {error}', file=sys.stderr)
        raise SystemExit(2)
    watch_active = True

    def on_hup(*_):
        nonlocal watch_active
        watch_active = False
        return _cancel_active_loops()

    # EOF also releases the portal while waiting for the user to choose a source.
    watch = GLib.io_add_watch(sys.stdin, GLib.PRIORITY_DEFAULT, GLib.IO_HUP, on_hup)
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    session = None
    closed_sub = None
    try:
        session = request(bus, 'CreateSession', '(a{sv})', session_handle_token=GLib.Variant(
            's', 'gemini_' + os.urandom(12).hex()))['session_handle']
        closed_sub = bus.signal_subscribe(DEST, SESSION, 'Closed', session, None, Gio.DBusSignalFlags.NONE,
                                          lambda *_: _cancel_active_loops())
        node, kind = select_source(bus, session)
        if watch_active and isinstance(watch, int) and watch > 0:
            GLib.source_remove(watch)
        watch_active = False
        stream_selected(bus, session, node, kind)
    finally:
        if watch_active and isinstance(watch, int) and watch > 0:
            GLib.source_remove(watch)
        watch_active = False
        if closed_sub is not None and isinstance(closed_sub, int):
            try:
                bus.signal_unsubscribe(closed_sub)
            except Exception:
                pass
        _cancelled = False
        if session is not None:
            try:
                bus.call_sync(DEST, session, SESSION, 'Close', None, None, Gio.DBusCallFlags.NONE, 1000, None)
            except GLib.Error as error:
                # Cancellation can remove the session before Close reaches the portal.
                gone = (Gio.DBusError.UNKNOWN_METHOD, Gio.DBusError.UNKNOWN_OBJECT)
                if not any(error.matches(Gio.dbus_error_quark(), code) for code in gone):
                    raise


if __name__ == '__main__':
    main()
