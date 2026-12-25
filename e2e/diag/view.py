import sys, gi
gi.require_version('Gtk', '3.0'); gi.require_version('WebKit2', '4.1')
from gi.repository import Gtk, WebKit2, GLib
import os
w = Gtk.Window(); v = WebKit2.WebView(); s = v.get_settings()
s.set_property('enable-mediasource', True); s.set_property('enable-write-console-messages-to-stdout', True); s.set_property('media-playback-requires-user-gesture', False); s.set_property('allow-file-access-from-file-urls', True)
w.add(v); w.show_all()
def title(*_):
    t = v.get_title() or ''
    if t.endswith('END'):
        print(t); Gtk.main_quit()
v.connect('notify::title', title)
v.load_uri('file://' + os.path.abspath(os.path.join(os.path.dirname(__file__), 'page.html')) + (('?only=' + sys.argv[1]) if len(sys.argv) > 1 else ''))
GLib.timeout_add_seconds(45, lambda: (print('TIMEOUT', v.get_title()), Gtk.main_quit()))
Gtk.main()
