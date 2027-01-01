# SPDX-License-Identifier: MIT
import errno
import importlib.util
import io
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import gi

gi.require_version('Gst', '1.0')
from gi.repository import Gst

spec = importlib.util.spec_from_file_location('capture', Path(__file__).with_name('linux-capture.py'))
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)
Gst.init(None)


class PortalTest(unittest.TestCase):
    def test_cancel_when_portal_already_removed_session(self):
        with patch.object(capture, 'check_required_elements'), \
                patch.object(capture.Gio, 'bus_get_sync') as connect, \
                patch.object(capture, 'request', return_value={'session_handle': '/session'}), \
                patch.object(capture, 'select_source', side_effect=SystemExit(0)), \
                patch.object(capture.GLib, 'io_add_watch'):
            close = connect.return_value.call_sync
            for name in ('UnknownMethod', 'UnknownObject', 'AccessDenied'):
                close.side_effect = capture.Gio.DBusError.new_for_dbus_error(
                    'org.freedesktop.DBus.Error.' + name, name)
                if name == 'AccessDenied':
                    with self.assertRaises(capture.GLib.Error):
                        capture.main()
                else:
                    with self.assertRaises(SystemExit) as cancelled:
                        capture.main()
                    self.assertEqual(cancelled.exception.code, 0)
            self.assertEqual(close.call_count, 3)

    def test_missing_gstreamer_element_exits_before_opening_portal(self):
        real_find = capture.Gst.ElementFactory.find

        def fake_find(name):
            if name == 'pipewiresrc':
                return None
            return real_find(name)

        stderr = io.StringIO()
        with patch.object(capture.Gst.ElementFactory, 'find', side_effect=fake_find), \
                patch.object(capture.Gio, 'bus_get_sync') as connect, \
                patch('sys.stderr', stderr):
            with self.assertRaises(SystemExit) as exc:
                capture.main()
            self.assertEqual(exc.exception.code, 2)
            connect.assert_not_called()
        self.assertIn('missing-dependency: Missing GStreamer plugin element(s): pipewiresrc', stderr.getvalue())

    def test_io_hup_during_portal_request_quits_mainloop_and_closes_session(self):
        reader, writer = os.pipe()
        with os.fdopen(reader) as stdin, os.fdopen(writer, 'w') as stdin_writer, \
                patch('sys.stdin', stdin), \
                patch.object(capture, 'check_required_elements'), \
                patch.object(capture.Gio, 'bus_get_sync') as connect, \
                patch.object(os, '_exit', side_effect=AssertionError('must not call os._exit')):
            bus = connect.return_value
            bus.get_unique_name.return_value = ':1.99'
            bus.signal_subscribe.return_value = 42
            call_count = {'n': 0}

            def fake_call_sync(_dest, obj_path, iface, method, *_args):
                if method == 'SelectSources':
                    # Close stdin while SelectSources mainloop is running -> triggers IO_HUP
                    capture.GLib.idle_add(lambda: (stdin_writer.close(), False)[1])
                elif method == 'Close':
                    call_count['n'] += 1
                    self.assertEqual(obj_path, '/session/test')
                    self.assertEqual(iface, capture.SESSION)

            bus.call_sync.side_effect = fake_call_sync

            orig_request = capture.request

            def fake_request(b, method, sig, *args, **kwargs):
                if method == 'CreateSession':
                    return {'session_handle': '/session/test'}
                return orig_request(b, method, sig, *args, **kwargs)

            with patch.object(capture, 'request', side_effect=fake_request):
                with self.assertRaises(SystemExit) as exc:
                    capture.main()
            self.assertEqual(exc.exception.code, 0)
            self.assertEqual(call_count['n'], 1, 'Portal Session.Close must run in finally on IO_HUP')


class StdinBufferTest(unittest.TestCase):
    def test_serve_processes_batched_and_split_frame_commands(self):
        pipeline = Gst.parse_launch(
            'videotestsrc is-live=true ! video/x-raw,width=64,height=64 ! '
            'fakesink name=latest sync=false enable-last-sample=true')
        reader, writer = os.pipe()
        emitted = []

        def fake_png(_sample, limit, _importer):
            emitted.append(limit)
            return f'data:image/png;base64,{limit}'

        def drive_stdin():
            if not emitted:
                return True
            os.write(writer, b'frame\nframe\n')
            capture.GLib.timeout_add(30, lambda: (os.write(writer, b'fra'), False)[1])
            capture.GLib.timeout_add(60, lambda: (os.write(writer, b'me\n'), False)[1])
            capture.GLib.timeout_add(100, lambda: (os.close(writer), False)[1])
            return False

        stdout = io.StringIO()
        with os.fdopen(reader) as stdin, patch('sys.stdin', stdin), \
                patch('sys.stdout', stdout), \
                patch.object(capture, 'png', side_effect=fake_png):
            tid = capture.GLib.timeout_add(40, drive_stdin)
            try:
                capture.serve(pipeline, 1, timeout_ms=2000)
            finally:
                src = capture.GLib.MainContext.default().find_source_by_id(tid)
                if src:
                    src.destroy()
        self.assertEqual(emitted, [320, 2560, 2560, 2560])
        self.assertEqual(pipeline.get_state(0).state, Gst.State.NULL)


class FrameRateTest(unittest.TestCase):
    def test_variable_rate_caps(self):
        for setting, expected in [(None, 5), ('2', 2), ('30', 30), ('0', 0),
                                  ('-1', 5), ('invalid', 5), ('2147483648', 5)]:
            with self.subTest(setting=setting), patch.dict(os.environ):
                if setting is None:
                    os.environ.pop('GEMINI_SCREEN_CAPTURE_MAX_FPS', None)
                else:
                    os.environ['GEMINI_SCREEN_CAPTURE_MAX_FPS'] = setting
                formats = capture.capture_caps(Gst.Caps.from_string('video/x-raw'))
                self.assertEqual(formats.get_size(), 2 if expected else 1)
                self.assertEqual(formats.get_structure(formats.get_size() - 1).to_string(), 'video/x-raw;')
                caps = formats.get_structure(0)
                self.assertEqual(caps.get_name(), 'video/x-raw')
                if expected:
                    self.assertEqual(caps.get_fraction('framerate'), (True, 0, 1))
                    self.assertEqual(caps.get_fraction('max-framerate'), (True, expected, 1))
                else:
                    self.assertEqual(caps.n_fields(), 0)

    @patch.object(capture, 'probe_dmabuf', side_effect=lambda: (None, Gst.Caps.new_empty()))
    def test_retry_only_before_first_frame(self, _probe):
        for setting, attempts in [('5', 2), ('0', 1)]:
            with self.subTest(setting=setting), patch.dict(os.environ, GEMINI_SCREEN_CAPTURE_MAX_FPS=setting):
                with patch.object(capture, 'stream_once', side_effect=capture.StartFailed('failed')) as start:
                    with self.assertRaises(capture.StartFailed):
                        capture.stream_selected('bus', '/session', 41, 1)
                    self.assertEqual(start.call_count, attempts)
                    self.assertEqual(start.call_args.args[:4], ('bus', '/session', 41, 1))
                    self.assertEqual(start.call_args.args[4].to_string(), 'video/x-raw')
                    self.assertIsNone(start.call_args.args[5])
        with patch.object(capture, 'stream_once', return_value=None) as start:
            capture.stream_selected('bus', '/session', 41, 1)
            self.assertEqual(start.call_count, 1)

    def test_silent_source_and_negotiation_error_stop_the_pipeline(self):
        for source in ['appsrc is-live=true', 'videotestsrc ! identity error-after=1']:
            with self.subTest(source=source):
                pipeline = Gst.parse_launch(source + ' ! fakesink name=latest sync=false')
                reader, writer = os.pipe()
                with os.fdopen(reader) as stdin, os.fdopen(writer, 'w'), patch('sys.stdin', stdin):
                    with self.assertRaises(capture.StartFailed):
                        capture.serve(pipeline, 1, timeout_ms=150)
                self.assertEqual(pipeline.get_state(0).state, Gst.State.NULL)


class DmaBufTest(unittest.TestCase):
    @unittest.skipUnless(hasattr(capture.GstVideo, 'video_dma_drm_fourcc_from_string'), 'needs DMA_DRM')
    def test_filter_amd_dcc_and_prefer_tiled_per_format(self):
        prefix = 'video/x-raw(memory:DMABuf),format=DMA_DRM,drm-format='
        caps = Gst.Caps.from_string(
            prefix + '(string){XR24,XR24:0x020000001866bb04,XR24:0x0200000018601b04};' +
            prefix + '(string){AR24:0x0200000018601b04,AR24,AR24:0x020000001866bb04};' +
            prefix + '(string){AB24,AB24:0x0100000000002000}')
        expected = Gst.Caps.from_string(prefix + '(string){XR24:0x0200000018601b04,'
                                        'AR24:0x0200000018601b04,AB24,AB24:0x0100000000002000}')
        self.assertTrue(capture.dmabuf_formats(caps).is_equal(expected))
        dcc = Gst.Caps.from_string(prefix + 'XR24:0x020000001866bb04')
        self.assertTrue(capture.dmabuf_formats(dcc).is_empty())

    @unittest.skipUnless(hasattr(capture.GstVideo, 'video_dma_drm_fourcc_from_string'), 'needs DMA_DRM')
    def test_linear_plane_must_fit_before_upload(self):
        video = capture.GstVideo
        caps = Gst.Caps.from_string('video/x-raw(memory:DMABuf),format=DMA_DRM,drm-format=XR24,'
                                    'width=3,height=2')
        for size in (1, 35, 36):
            with self.subTest(size=size):
                buf = Gst.Buffer.new_allocate(None, size, None)
                video.buffer_add_video_meta_full(buf, 0, video.VideoFormat.BGRX, 3, 2, 1,
                                                 [4, 0, 0, 0], [16, 0, 0, 0])
                sample = Gst.Sample.new(buf, caps, None, None)
                if size == 36:
                    capture.check_linear_frame(sample)
                else:
                    with self.assertRaisesRegex(capture.ImportFailed, 'Incomplete linear'):
                        capture.import_frame(None, sample)

    @patch.dict(os.environ, GEMINI_SCREEN_CAPTURE_MAX_FPS='5')
    def test_retry_preserves_modifiers_until_import_fails(self):
        dma = Gst.Caps.from_string('video/x-raw(memory:DMABuf),format=DMA_DRM,'
                                   'drm-format=(string){XR24,XR24:0x0200000000000104}')
        importer = Gst.Pipeline.new(None)
        importer.set_state(Gst.State.READY)
        failures = [capture.StartFailed('timeout'), capture.ImportFailed('import failed'), None]
        with patch.object(capture, 'probe_dmabuf', return_value=(importer, dma.copy())), \
                patch.object(capture, 'stream_once', side_effect=failures) as start:
            capture.stream_selected('bus', '/session', 41, 1)
        first, retry, fallback = [call.args for call in start.call_args_list]
        for args in (first, retry, fallback):
            self.assertEqual(args[:4], ('bus', '/session', 41, 1))
        self.assertEqual(first[4].get_size(), 4)
        for i in (0, 1):
            self.assertEqual(first[4].get_structure(i).get_fraction('max-framerate'), (True, 5, 1))
        self.assertTrue(first[4].copy_nth(0).is_subset(dma))
        self.assertTrue(first[4].copy_nth(2).is_equal(dma))
        self.assertEqual(first[4].copy_nth(3).to_string(), 'video/x-raw')
        self.assertEqual(retry[4].get_size(), 2)
        self.assertTrue(retry[4].copy_nth(0).is_equal(dma))
        self.assertEqual(retry[4].copy_nth(1).to_string(), 'video/x-raw')
        self.assertEqual(fallback[4].to_string(), 'video/x-raw')
        self.assertIsNone(fallback[5])
        self.assertEqual(importer.get_state(0).state, Gst.State.NULL)

    def test_missing_gl_plugin_keeps_raw_capture(self):
        with patch.object(Gst, 'parse_launch', side_effect=capture.GLib.Error('missing glupload')):
            importer, caps = capture.probe_dmabuf()
        self.assertIsNone(importer)
        self.assertTrue(caps.is_empty())

    def test_failed_dmabuf_preview_is_a_start_failure(self):
        pipeline = Gst.parse_launch('fakesrc is-live=true sizetype=fixed sizemax=16 ! '
                                    'video/x-raw(memory:DMABuf),format=DMA_DRM,drm-format=XR24,'
                                    'width=2,height=2 ! fakesink name=latest sync=false')
        reader, writer = os.pipe()
        with os.fdopen(reader) as stdin, os.fdopen(writer, 'w'), patch('sys.stdin', stdin), \
                patch.object(capture, 'import_frame', side_effect=RuntimeError('bad modifier')) as load:
            with self.assertRaisesRegex(capture.ImportFailed, 'bad modifier'):
                capture.serve(pipeline, 1, timeout_ms=1000)
            load.assert_called_once()
        self.assertEqual(pipeline.get_state(0).state, Gst.State.NULL)

    def test_importer_bus_is_flushed_after_import_success_and_failure(self):
        importer = Gst.parse_launch(
            'appsrc name=input format=time ! fakesink name=output sync=false async=false enable-last-sample=false')
        importer.set_state(Gst.State.READY)
        bus = importer.get_bus()
        self.assertTrue(bus.have_pending(), 'READY transition should initially queue bus messages')
        capture._set_bus_flushing(importer, True)
        self.assertFalse(bus.have_pending(), 'set_flushing(True) must clear queued bus messages')

        caps = Gst.Caps.from_string('video/x-raw,format=RGBA,width=2,height=2')
        buf = Gst.Buffer.new_allocate(None, 16, None)
        sample = Gst.Sample.new(buf, caps, None, None)

        # Success path: push returns OK and try-pull-sample returns sample; bus must end flushed with 0 pending
        with patch.object(capture, 'check_linear_frame'), \
                patch.object(importer, 'get_by_name') as get_elem:
            inp = get_elem.side_effect = lambda name: (
                type('In', (), {'emit': lambda _s, *_a: Gst.FlowReturn.OK})()
                if name == 'input' else
                type('Out', (), {'emit': lambda _s, *_a: sample})()
            )
            _ = inp
            out = capture.import_frame(importer, sample)
            self.assertIs(out, sample)
        self.assertFalse(bus.have_pending(), 'importer GstBus must not retain messages after import_frame')

        # Error path: posted ERROR is parsed into ImportFailed and bus still ends flushed
        with patch.object(capture, 'check_linear_frame'), \
                patch.object(importer, 'get_by_name') as get_elem:
            def fail_elem(name):
                if name == 'input':
                    def emit_fail(*_a):
                        bus.post(Gst.Message.new_error(importer, capture.GLib.Error('gl upload boom'), 'dbg'))
                        return Gst.FlowReturn.ERROR
                    return type('In', (), {'emit': emit_fail})()
                return type('Out', (), {'emit': lambda *_a: None})()

            get_elem.side_effect = fail_elem
            with self.assertRaisesRegex(capture.ImportFailed, 'gl upload boom'):
                capture.import_frame(importer, sample)
        self.assertFalse(bus.have_pending(), 'importer GstBus must be flushed after error path too')
        importer.set_state(Gst.State.NULL)

    def test_non_dmabuf_first_frame_releases_unused_importer_immediately(self):
        pipeline = Gst.parse_launch(
            'videotestsrc is-live=true ! video/x-raw,width=64,height=64 ! '
            'fakesink name=latest sync=false enable-last-sample=true')
        importer = Gst.parse_launch(
            'appsrc name=input format=time ! fakesink name=output sync=false async=false enable-last-sample=false')
        importer.set_state(Gst.State.READY)
        self.assertEqual(importer.get_state(0).state, Gst.State.READY)

        reader, writer = os.pipe()
        states_during_stream = []

        def fake_png(_sample, limit, passed_importer):
            if limit == 2560:
                states_during_stream.append((importer.get_state(0).state, passed_importer))
            return f'data:image/png;base64,{limit}'

        emitted_first = {'done': False}
        orig_fake_png = fake_png

        def wrapped_png(sample, limit, passed_importer):
            res = orig_fake_png(sample, limit, passed_importer)
            if limit == 320:
                emitted_first['done'] = True
            return res

        def drive_stdin():
            if not emitted_first['done']:
                return True
            os.write(writer, b'frame\n')
            capture.GLib.timeout_add(50, lambda: (os.close(writer), False)[1])
            return False

        stdout = io.StringIO()
        with os.fdopen(reader) as stdin, patch('sys.stdin', stdin), \
                patch('sys.stdout', stdout), \
                patch.object(capture, 'png', side_effect=wrapped_png):
            tid = capture.GLib.timeout_add(30, drive_stdin)
            try:
                capture.serve(pipeline, 1, timeout_ms=2000, importer=importer)
            finally:
                src = capture.GLib.MainContext.default().find_source_by_id(tid)
                if src:
                    src.destroy()

        self.assertEqual(len(states_during_stream), 1)
        self.assertEqual(states_during_stream[0][0], Gst.State.NULL,
                         'unused GL importer must be set to NULL immediately after non-DMA-BUF first frame')
        self.assertIsNone(states_during_stream[0][1],
                          'subsequent frames must not receive a released importer')
        self.assertEqual(importer.get_state(0).state, Gst.State.NULL)


class InheritedFDsTest(unittest.TestCase):
    def test_close_inherited_fds_closes_inheritable_only(self):
        leaked_r, leaked_w = os.pipe()
        owned_r, owned_w = os.pipe()
        os.set_inheritable(leaked_r, True)
        os.set_inheritable(leaked_w, True)
        os.set_inheritable(owned_r, False)
        os.set_inheritable(owned_w, False)
        try:
            closed = capture.close_inherited_fds()
            self.assertGreaterEqual(closed, 2)
            for fd in (leaked_r, leaked_w):
                with self.assertRaises(OSError) as ctx:
                    os.fstat(fd)
                self.assertEqual(ctx.exception.errno, errno.EBADF)
            # Non-inheritable FDs owned by Python/GLib must remain untouched.
            os.write(owned_w, b'ok')
            self.assertEqual(os.read(owned_r, 2), b'ok')
        finally:
            for fd in (leaked_r, leaked_w, owned_r, owned_w):
                try:
                    os.close(fd)
                except OSError:
                    pass

    def test_close_inherited_fds_fallback_without_proc(self):
        leaked_r, leaked_w = os.pipe()
        os.set_inheritable(leaked_r, True)
        os.set_inheritable(leaked_w, True)
        try:
            with patch.object(os, 'listdir', side_effect=OSError('no proc')):
                closed = capture.close_inherited_fds()
            self.assertGreaterEqual(closed, 2)
            for fd in (leaked_r, leaked_w):
                with self.assertRaises(OSError) as ctx:
                    os.fstat(fd)
                self.assertEqual(ctx.exception.errno, errno.EBADF)
        finally:
            for fd in (leaked_r, leaked_w):
                try:
                    os.close(fd)
                except OSError:
                    pass

    def test_close_inherited_fds_in_subprocess(self):
        leaked_r, leaked_w = os.pipe()
        os.set_inheritable(leaked_r, True)
        script_path = str(Path(__file__).with_name('linux-capture.py'))
        probe = (
            'import errno, importlib.util, os\n'
            f'spec = importlib.util.spec_from_file_location("capture", {script_path!r})\n'
            'mod = importlib.util.module_from_spec(spec)\n'
            'spec.loader.exec_module(mod)\n'
            f'fd = {leaked_r}\n'
            'assert os.get_inheritable(fd) is True\n'
            'closed = mod.close_inherited_fds()\n'
            'assert closed >= 1\n'
            'try:\n'
            '    os.fstat(fd)\n'
            '    raise AssertionError("leaked fd still open")\n'
            'except OSError as e:\n'
            '    assert e.errno == errno.EBADF\n'
            'print("OK")\n'
        )
        try:
            res = subprocess.run(
                [sys.executable, '-c', probe],
                pass_fds=(leaked_r,),
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(res.stdout.strip(), 'OK')
        finally:
            os.close(leaked_r)
            os.close(leaked_w)


if __name__ == '__main__':
    unittest.main()
