import base64
import io
import json
import sqlite3
import tempfile
import threading
import unittest
import wave
from pathlib import Path
from http.cookiejar import CookieJar
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request,build_opener,HTTPCookieProcessor,ProxyHandler

from accounts import AccountStore, AccountRegistry
from agent import PracticeEngine, PracticeError
from server import Handler
from test_agent import FakeAssessor


class AccountsTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.path=Path(self.temp.name)/'accounts.sqlite3'
        self.store=AccountStore(self.path)
        self.a,self.token=self.store.register('Alice','a-strong-password')
        self.b,self.other=self.store.register('Bob','b-strong-password')
    def tearDown(self):self.temp.cleanup()
    def test_password_hash_login_expiry_and_revocation(self):
        with self.store.connect() as db:
            row=db.execute('SELECT * FROM users WHERE id=?',(self.a['id'],)).fetchone()
            self.assertNotEqual(bytes(row['password_hash']),b'a-strong-password')
            self.assertEqual(len(row['salt']),16)
        user,token=self.store.login('alice','a-strong-password')
        self.assertEqual(user,self.a)
        self.assertEqual(AccountStore(self.path).user(token),self.a)
        with self.assertRaises(PracticeError):self.store.login('Alice','wrong-password')
        self.store.logout(token);self.assertIsNone(self.store.user(token))
        with self.store.connect() as db:db.execute('UPDATE logins SET expires=0')
        self.assertIsNone(self.store.user(self.token))
        with self.assertRaises(PracticeError):self.store.register('ALICE','another-password')
    def test_durable_history_states_draw_pool_and_isolation(self):
        registry=AccountRegistry(FakeAssessor(),self.store)
        context=registry.get(self.a['id'])
        result=context.engine.create(1)
        self.store.checkpoint(self.a['id'],context,result['id'],'practice')
        restored=AccountRegistry(FakeAssessor(),AccountStore(self.path)).get(self.a['id'])
        self.assertEqual(restored.engine.public(restored.engine.get(result['id']))['question'],result['question'])
        self.assertIn(result['question']['id'],restored.engine.seen[1])
        self.assertEqual(len(self.store.history(self.a['id'])),1)
        self.assertEqual(self.store.history(self.b['id']),[])
        with self.assertRaises(PracticeError):registry.get(self.b['id']).engine.get(result['id'])
        self.store.save_record(self.a['id'],dict(result,report={'overall':{'display_band':6}}),True)
        self.store.save_record(self.a['id'],dict(result,report=None))
        self.assertIsNotNone(self.store.history(self.a['id'])[0]['report'])
    def test_recordings_survive_reload_and_cannot_be_read_by_another_account(self):
        buf=io.BytesIO()
        with wave.open(buf,'wb') as wav:
            wav.setnchannels(1);wav.setsampwidth(2);wav.setframerate(24000);wav.writeframes(b'\0\0'*24000)
        self.store.save_clip(self.a['id'],{'session_id':'s1','clip_id':'q1','audio':base64.b64encode(buf.getvalue()).decode(),'part':1,'question':{'text':'A question?'}})
        reloaded=AccountStore(self.path)
        self.assertEqual(reloaded.clip(self.a['id'],'s1','q1'),buf.getvalue())
        self.assertEqual(reloaded.clips(self.a['id'],'s1')[0]['duration'],1)
        with self.assertRaises(PracticeError):reloaded.clip(self.b['id'],'s1','q1')
        self.assertEqual(reloaded.clips(self.b['id'],'s1'),[])
        reloaded.clear_history(self.b['id'])
        self.assertTrue(reloaded.clips(self.a['id'],'s1'))
        reloaded.clear_history(self.a['id']);self.assertEqual(reloaded.clips(self.a['id'],'s1'),[])


class AuthHTTPTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        class TestHandler(Handler):
            engine=PracticeEngine(FakeAssessor())
            def log_message(self,*args):pass
        self.handler=TestHandler
        self.server=ThreadingHTTPServer(('127.0.0.1',0),TestHandler)
        self.server.database_path=Path(self.temp.name)/'accounts.sqlite3'
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
        self.url='http://localhost:'+str(self.server.server_port)
        self.a=self.browser();self.b=self.browser()
    def browser(self):return build_opener(ProxyHandler({}),HTTPCookieProcessor(CookieJar()))
    def request(self,browser,path,body=None):
        request=Request(self.url+path,data=json.dumps(body).encode() if body is not None else None,headers={'Content-Type':'application/json','X-Practice-Client':'1'})
        with browser.open(request,timeout=15) as r:return json.load(r),r.headers
    def tearDown(self):
        self.server.shutdown();self.server.server_close();self.thread.join();self.temp.cleanup()
    def test_login_gate_account_isolation_and_new_browser_restore(self):
        self.assertIsNone(self.request(self.a,'/api/auth/me')[0]['user'])
        for path in ['/api/history','/api/config','/api/recordings?session_id=x']:
            with self.assertRaises(HTTPError) as denied:self.request(self.a,path)
            self.assertEqual(denied.exception.code,401)
        _,headers=self.request(self.a,'/api/auth/register',{'username':'Alice','password':'a-strong-password'})
        self.assertIn('HttpOnly',headers['Set-Cookie']);self.assertIn('SameSite=Strict',headers['Set-Cookie'])
        self.request(self.b,'/api/auth/register',{'username':'Bob','password':'b-strong-password'})
        session,_=self.request(self.a,'/api/sessions',{'part':1})
        history,_=self.request(self.a,'/api/history');self.assertEqual(history['records'][0]['id'],session['id'])
        self.assertEqual(self.request(self.b,'/api/history')[0]['records'],[])
        with self.assertRaises(HTTPError):self.request(self.b,'/api/sessions/'+session['id'])
        fresh=self.browser();self.request(fresh,'/api/auth/login',{'username':'alice','password':'a-strong-password'})
        self.assertEqual(self.request(fresh,'/api/history')[0]['records'][0]['question'],session['question'])
        self.request(self.a,'/api/auth/logout',{})
        with self.assertRaises(HTTPError):self.request(self.a,'/api/history')
        self.assertTrue(self.request(fresh,'/api/history')[0]['records'])
        self.request(fresh,'/api/history/clear',{})
        self.assertEqual(self.request(fresh,'/api/history')[0]['records'],[])

if __name__=='__main__':unittest.main()
