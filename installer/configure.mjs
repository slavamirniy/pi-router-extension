import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { modelsURL, mergeModels } from '../models.mjs';
import { prepareFriendly } from './friendly.mjs';

async function readJSON(file, fallback) {
  let raw;
  try { raw=await fs.readFile(file); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read configuration: ${file} (${error.code || 'read failed'})`);
  }
  const text=(raw[0]===0xff&&raw[1]===0xfe?new TextDecoder('utf-16le').decode(raw):raw[0]===0xfe&&raw[1]===0xff?new TextDecoder('utf-16be').decode(raw):raw.toString('utf8')).replace(/^\uFEFF/,'');
  // Pi's ModelConfig accepts line comments and trailing commas. Preserve URLs
  // and comment-like text inside strings while accepting the same syntax.
  const normalized=text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g,m=>m[0]==='"'?m:'')
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g,(m,tail)=>tail??(m[0]==='"'?m:''));
  if(!normalized.trim()) return fallback;
  try { return JSON.parse(normalized); }
  catch(error) {
    // Parser messages may quote a credential. Report only numeric location.
    const location=error.message.match(/(?:position \d+|line \d+ column \d+)/)?.[0];
    throw new Error(`Invalid configuration: ${file} (invalid JSON${location?'; '+location:''}). Original file left unchanged.`);
  }
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
async function atomic(file, content) {
  await fs.mkdir(path.dirname(file), {recursive:true,mode:0o700});
  const temporary = `${file}.tmp.${process.pid}`;
  try { await fs.writeFile(temporary, content, {mode:0o600}); await fs.rename(temporary,file); if (process.platform !== 'win32') await fs.chmod(file,0o600); }
  finally { await fs.rm(temporary,{force:true}); }
}
async function backup(file, stamp) {
  try { await fs.copyFile(file,`${file}.bak.${stamp}`); if (process.platform !== 'win32') await fs.chmod(`${file}.bak.${stamp}`,0o600); }
  catch(error) { if (error.code !== 'ENOENT') throw error; }
}
async function remoteModels(baseURL,key,fetcher,timeout) {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(),timeout);
  try {
    const response = await fetcher(modelsURL(baseURL),{headers:{Authorization:`Bearer ${key}`,Accept:'application/json'},signal:controller.signal,redirect:'error'});
    if (!response.ok || !response.body) throw new Error('Catalogue unavailable');
    const reader=response.body.getReader(); const decoder=new TextDecoder(); let text='',size=0;
    try { while(true){const {value,done}=await reader.read(); if(done) break; size+=value.byteLength; if(size>1024*1024) throw new Error('Catalogue too large'); text+=decoder.decode(value,{stream:true});} text+=decoder.decode(); }
    finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
    const body=JSON.parse(text);
    if(!Array.isArray(body.data)||body.has_more===true||body.data.length>5000||body.data.some(m=>!m||typeof m.id!=='string'||!/^[a-zA-Z0-9_.:/-]{1,128}$/.test(m.id))) throw new Error('Incomplete catalogue');
    return {data:body.data};
  } finally { clearTimeout(timer); }
}

export async function configure(options, dependencies={}) {
  const configDir=path.resolve(options.configDir || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(),'.pi','agent'));
  const provider=options.provider || 'router';
  if(!/^[a-zA-Z0-9_.-]{1,64}$/.test(provider)) throw new Error('PI_PROVIDER_NAME must use letters, digits, dots, dashes or underscores');
  if(typeof options.baseURL!=='string'||!options.baseURL.trim()) throw new Error('Set PI_BASE_URL to your OpenAI-compatible API URL, including /v1');
  const url=new URL(options.baseURL.trim());
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash) throw new Error('PI_BASE_URL must be an HTTP(S) URL without credentials or query parameters');
  const baseURL=url.href.replace(/\/+$/,'');
  const modelsFile=path.join(configDir,'models.json'),settingsFile=path.join(configDir,'settings.json');
  const models=await readJSON(modelsFile,{providers:{}}),settings=await readJSON(settingsFile,{});
  if(!object(models)||!object(settings)||(models.providers!==undefined&&!object(models.providers))) throw new Error('Pi configuration must contain JSON objects');
  models.providers??={};
  const existing=models.providers[provider];
  const addressChanged=!!existing&&existing.baseUrl?.replace(/\/+$/,'')!==baseURL;
  // Never forward a saved credential to a new address implicitly. The install
  // command supplies both values when replacing an existing connection.
  if(addressChanged&&!options.apiKey?.trim()) throw new Error('Set PI_API_KEY when changing PI_BASE_URL');
  const key=options.apiKey?.trim() || existing?.apiKey;
  if(typeof key!=='string'||!key||/[\r\n\0]/.test(key)) throw new Error('Set PI_API_KEY to your client API key');
  const connectionChanged=addressChanged||!!existing&&key!==existing.apiKey;
  const template={...(connectionChanged?{}:existing),api:'openai-completions',baseUrl:baseURL};
  // Per-model baseUrl, headers and compatibility options belong to the old
  // connection too. Do not merge them into a different endpoint/key.
  let discovered=!connectionChanged&&Array.isArray(existing?.models)?existing.models:[],refreshed=false;
  try { const catalog=await remoteModels(baseURL,key,dependencies.fetch??globalThis.fetch,dependencies.timeout??10000); discovered=mergeModels(discovered,catalog.data,template);refreshed=true; }
  catch { /* Offline installation keeps the previous list; startup can refresh later. */ }
  models.providers[provider]={...template,apiKey:key,models:discovered};
  let selected=discovered.some(m=>m.id===options.defaultModel)?options.defaultModel:undefined;
  const preferredModelUnavailable=!!options.defaultModel&&!selected;
  // Default model for a fresh install: DeepSeek Flash — быстрый и дешёвый вариант
  // для сборки приложений. Если его нет в каталоге, берём другой DeepSeek, затем
  // Kimi K3 и только потом первую модель списка.
  const byId=(pattern)=>discovered.find(m=>pattern.test(String(m.id).split('/').at(-1)))?.id;
  const fallback=byId(/^deepseek[-_.]?v?4[-_.]?1[-_.]?flash$/i)
    ??byId(/^deepseek[-_.]?v?4[-_.]?flash/i)
    ??byId(/^deepseek/i)
    ??byId(/^kimi[-_.]?k3$/i)
    ??discovered[0]?.id;
  selected??=settings.defaultProvider===provider&&discovered.some(m=>m.id===settings.defaultModel)?settings.defaultModel:fallback;
  settings.defaultProvider=provider;
  if(selected) settings.defaultModel=selected;
  else delete settings.defaultModel;
  const installFriendly=await prepareFriendly(settings,configDir);
  const stamp=`${Date.now()}.${process.pid}`;
  await fs.mkdir(configDir,{recursive:true,mode:0o700});
  await backup(modelsFile,stamp);await backup(settingsFile,stamp);
  await installFriendly(stamp);
  await atomic(modelsFile,JSON.stringify(models,null,2)+'\n');
  await atomic(settingsFile,JSON.stringify(settings,null,2)+'\n');
  return {provider,baseURL,configDir,connectionChanged,models:discovered.length,refreshed,defaultModel:selected,preferredModelUnavailable,extensionInstalled:true,uiInstalled:true,uiVersion:installFriendly.version};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const input=readFileSync(0,'utf8');
    const options=input.includes('\0')?Object.fromEntries(['apiKey','baseURL','provider','defaultModel','configDir'].map((k,i)=>[k,input.split('\0')[i]||undefined])):JSON.parse(input);
    const result=await configure(options);
    console.log(`Pi configured: ${result.provider}, ${result.models} models. Installed pi-friendly ${result.uiVersion} (browser UI and quota included).`);
    console.log('Restart any previously running Pi session to use the updated interface.');
    console.log(`API address: ${result.baseURL}\nConfiguration: ${result.configDir}`);
    if(!result.refreshed) console.warn(result.connectionChanged?'Connection updated. Model list unavailable; pi will try again on startup.':'Model list could not be refreshed. Previous models retained; pi will try again on startup.');
    if(result.preferredModelUnavailable&&result.defaultModel) console.warn(`Preferred model unavailable. Selected: ${result.defaultModel}`);
    if(!result.models) console.warn('No models available yet. Check the API address/key and run /models-refresh in pi.');
  } catch(error) { console.error(`Installation stopped: ${error.message?.includes('PI_')||error.message?.includes('configuration')?error.message:'Could not configure pi; existing files were preserved where possible.'}`);process.exitCode=1; }
}
