"""Mocked-HTTP assertions: client request shapes for resolve->ack->history->claim->reply->status->close."""
import json, os, subprocess, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
seen=[]
class H(BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def _r(self):
        n=int(self.headers.get('Content-Length') or 0)
        body=self.rfile.read(n).decode() if n else ''
        seen.append((self.command,self.path,body))
        out=json.dumps({"ok":True,"wake_id":"wake-x","session_id":"sess-x","claim_id":"claim-x","generation":3,"post_intent_id":"post-x","post_state":"posted","discord_msg_id":"123"}).encode()
        self.send_response(200); self.send_header('Content-Type','application/json'); self.end_headers(); self.wfile.write(out)
    do_GET=_r; do_POST=_r
srv=HTTPServer(('127.0.0.1',0),H); port=srv.server_address[1]
threading.Thread(target=srv.serve_forever,daemon=True).start()
tmp=tempfile.mkdtemp()
subprocess.run([sys.executable,'riley_client_min.py','keygen',tmp+'/k'],capture_output=True,check=True)
env={**os.environ,'RILEY_KEY':tmp+'/k/private.pem','RILEY_KID':'riley-2026-01'}
src=open('riley_client_min.py').read().replace(
 'BASE = "https://riley-test-machine.arppithandrewsee.workers.dev"',f'BASE = "http://127.0.0.1:{port}"')
open(tmp+'/client.py','w').write(src)
def run(*a):
    p=subprocess.run([sys.executable,tmp+'/client.py',*a],env=env,capture_output=True,text=True)
    assert p.returncode==0,(a,p.stderr); return json.loads(p.stdout)
run('resolve'); run('ack','wake-x','sess-x'); run('history','sess-x','0')
run('claim','sess-x','111'); run('heartbeat','claim-x')
run('reply','claim-x','sess-x','3','hello','111'); run('status','post-x')
run('state','sess-x'); run('close-ack','sess-x','close-x')
checks=[
 ('POST','/core/v8/wake/resolve'),('POST','/core/v8/wake/ack'),
 ('GET','/session/sess-x/history'),('POST','/core/v8/claim'),
 ('POST','/core/v8/claim/heartbeat'),('POST','/machine'),
 ('GET','/core/v8/post/status'),('GET','/core/v8/session/state'),
 ('POST','/core/v8/session/close-ack')]
for (m,path),(sm,spath,body) in zip(checks,seen):
    assert sm==m and spath.startswith(path),(m,path,sm,spath)
    if m=='POST':
        b=json.loads(body)
        assert b['kid']=='riley-2026-01' and b['agent']=='riley' and b['sig'] and '=' not in b['sig'],b
    else:
        assert 'kid=riley-2026-01' in spath and 'sig=' in spath,spath
reply=json.loads(seen[5][2]); assert reply['turn_id']=='claim-x' and reply['generation']==3
print(f"mock suite ok: {len(seen)} requests, shapes + base64url sig + agent fields verified")
