import { Account, request } from './account.mjs';
import { initSketch } from './handdrawn.mjs';

const $=id=>document.getElementById(id);
let mode='login',pending=true,destroySketch;
function setMode(next) {
  mode=next;
  for(const value of ['login','register']) {
    $('auth-'+value+'-tab').classList.toggle('selected',value===mode);
    $('auth-'+value+'-tab').setAttribute('aria-selected',String(value===mode));
  }
  $('auth-confirm-row').hidden=mode!=='register';
  $('auth-confirm').required=mode==='register';
  $('auth-password').autocomplete=mode==='register'?'new-password':'current-password';
  $('auth-password').minLength=mode==='register'?8:1;
  $('auth-password').placeholder=mode==='register'?'至少 8 个字符':'输入密码';
  $('auth-submit').textContent=mode==='register'?'注册并开始练习':'登录';
  $('auth-status').textContent='';
}
async function enter(user, cloud) {
  const account=new Account(user, cloud);
  await account.load();
  globalThis.speakingAccount=account;
  $('account-name').textContent=user.username;
  let legacy=[];
  try {const rows=JSON.parse(localStorage.getItem('speakwell-history')||'[]');if(Array.isArray(rows))legacy=rows;}catch{}
  $('import-local-history').hidden=!!localStorage.getItem('speakwell-legacy-imported')||!legacy.length;
  $('auth-view').hidden=true;$('workspace-shell').hidden=false;
  destroySketch?.();destroySketch=null;
  try { await import('./app.js'); }
  catch(error) { $('auth-view').hidden=false;$('workspace-shell').hidden=true;delete globalThis.speakingAccount;throw error; }
}
$('auth-login-tab').onclick=()=>!pending&&setMode('login');
$('auth-register-tab').onclick=()=>!pending&&setMode('register');
$('auth-form').onsubmit=async event=>{
  event.preventDefault();if(pending)return;
  const password=$('auth-password').value;
  if(mode==='register'&&password!==$('auth-confirm').value){$('auth-status').textContent='两次输入的密码不一致。';return;}
  pending=true;$('auth-submit').disabled=true;$('auth-status').textContent='';
  $('auth-submit').textContent=mode==='register'?'正在注册…':'正在登录…';
  try {
    const {user,cloud}=await request('/api/auth/'+mode,{username:$('auth-username').value,password});
    $('auth-password').value='';$('auth-confirm').value='';
    await enter(user,cloud);
  } catch(error){$('auth-status').textContent=error.message;}
  finally{pending=false;$('auth-submit').disabled=false;$('auth-submit').textContent=mode==='register'?'注册并开始练习':'登录';}
};
setMode('login');
destroySketch=initSketch();
try {
  const {user,cloud}=await request('/api/auth/me');
  if(user)await enter(user,cloud);
} catch(error){$('auth-status').textContent=error.message;}
finally{pending=false;$('auth-submit').disabled=false;}
