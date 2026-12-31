import { unlockKeyBox } from "../src/keybox";
import type { EncryptionState } from "../shared/src/protocol";
import { readFile, writeFile, stat, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { contentMac, deriveKeys, fileIdForPath, openBytes, plainFileId, plainMac, encryptBytes } from "../shared/src/crypto";
import { bodyAad, patchAad, applyPatch } from "../shared/src/patch";
import { MIN_SECRET_LENGTH, MAX_FILE_BYTES, type PayloadCipher, type Encoding } from "../shared/src/protocol";
import { canDelta } from "../src/sync-plan";

const help = `Inkwell 0.4.2-beta.2 · Node 22+
Set INKWELL_URL, then login or supply INKWELL_TOKEN. Use INKWELL_VAULT and
INKWELL_SECRET (encrypted vault only). Never pass credentials as arguments.
login (INKWELL_CODE + INKWELL_LOGIN_KEY, or single-user INKWELL_ACCESS_TOKEN)
logout | vaults | list [query] | get PATH [new-local-file] | history PATH
create PATH FILE | update PATH FILE REV | append PATH FILE REV | delete PATH REV --confirm
Use - for stdin. JSON except get (bytes on stdout, metadata on stderr).`;

type Item = {fileId:string;pathCipher:PayloadCipher;contentMac:string;rev:number;size:number;encoding:Encoding;mtime:number};
type Vault = {id:string;name:string;encrypted:boolean};
type Body = Item & {vault:string;contentCipher:PayloadCipher;liveDelta?:{baseMac:string;patchCipher:PayloadCipher}};
const decoder = new TextDecoder("utf-8",{fatal:true});
const display = (value:unknown) => console.log(JSON.stringify(value));
function safe(path:string) {
  return path.length<=1024 && !/[\\:\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every(p=>p && !p.startsWith(".") && p===p.trim());
}
async function input(file:string) {
  if (file!=="-") {
    if ((await stat(file)).size>MAX_FILE_BYTES) throw Error("File too large");
    return readFile(file);
  }
  const chunks:Buffer[]=[];
  let length=0;
  for await(const chunk of process.stdin) {
    length+=chunk.length;
    if(length>MAX_FILE_BYTES) throw Error("Input too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function run() {
  const [op,path,arg,version,...extra]=process.argv.slice(2);
  if (!op || op==="--help" || op==="help") return console.log(help);
  if (extra.length) throw Error(help);
  const env=process.env;
  if (!env.INKWELL_URL) throw Error("Set INKWELL_URL to your own server");
  const url=new URL(env.INKWELL_URL);
  if (url.username||url.password||url.pathname!=="/"||url.hash||url.search||
      (url.protocol!=="https:" && !(url.protocol==="http:"&&["localhost","[::1]","127.0.0.1"].includes(url.hostname)))) throw Error("Expected a secure server origin");
  const dir=join(env.INKWELL_HOME||homedir(),".inkwell");
  const session=join(dir,"session.json");
  let token=env.INKWELL_TOKEN;
  async function api<T>(route:string,data?:unknown,method=data===undefined?"GET":"POST"):Promise<T> {
    const headers:Record<string,string>={"Content-Type":"application/json"};
    if (token) headers.authorization="Bearer "+token;
    if (env.INKWELL_ACCESS_TOKEN) headers["x-access-token"]=env.INKWELL_ACCESS_TOKEN;
    const r=await fetch(url.origin+"/api/v1"+route,{method,headers,body:JSON.stringify(data),redirect:"error",signal:AbortSignal.timeout(90000)});
    if (!r.ok) throw Error("HTTP "+r.status+(r.status===409?" · changed since last read, refresh before retrying":""));
    return r.json() as Promise<T>;
  }
  if (op==="login") {
    if (path || !!env.INKWELL_CODE!==!!env.INKWELL_LOGIN_KEY) throw Error(help);
    token=undefined;
    const sessionInfo=env.INKWELL_CODE ?
      await api<{apiToken:string}>("/pairing/redeem",{code:env.INKWELL_CODE,secret:env.INKWELL_LOGIN_KEY}) :
      await api<{apiToken?:string}>("/bootstrap?issue=1");
    if (!sessionInfo.apiToken) throw Error("Pairing credentials required");
    await mkdir(dir,{recursive:true,mode:0o700});
    await writeFile(session,JSON.stringify({origin:url.origin,token:sessionInfo.apiToken}),{mode:0o600,flag:"wx"});
    return display({loggedIn:true,origin:url.origin});
  }
  if (!token) {
    const saved=JSON.parse(await readFile(session,"utf8").catch(()=>{throw Error("Login required");}));
    if (saved.origin!==url.origin || !saved.token) throw Error("Session belongs to a different origin");
    token=saved.token;
  }
  if (op==="logout") {
    await api("/logout",{});
    if (!env.INKWELL_TOKEN) await rm(session,{force:true});
    return display({loggedOut:true});
  }
  const {vaults}=await api<{vaults:Vault[]}>("/vaults");
  if (op==="vaults") return display(vaults.map(({id,name,encrypted})=>({id,name,encrypted})));
  const vault=vaults.find(v=>v.id===env.INKWELL_VAULT)??vaults.find(v=>v.name===env.INKWELL_VAULT);
  if (!vault) throw Error("Set INKWELL_VAULT to a vault ID or name");
  const secret=env.INKWELL_SECRET?.trim()??"";
  if (vault.encrypted && secret.length<MIN_SECRET_LENGTH) throw Error("Set INKWELL_SECRET locally for this encrypted vault");
  const state=await api<EncryptionState>("/vaults/"+encodeURIComponent(vault.id)+"/encryption");
  if (state.conversion || state.encrypted!==vault.encrypted) throw Error("Finish the vault conversion in Obsidian first");
  const key = state.encrypted && state.box ? (await unlockKeyBox(vault.id,secret,state.box)
    .catch(()=>{throw Error("Cannot unlock this vault with INKWELL_SECRET");})).secret : secret;
  const keys=vault.encrypted?await deriveKeys(key):null;
  const fingerprint=(bytes:Uint8Array)=>keys?contentMac(keys.idKey,bytes):plainMac(bytes);
  const seal=(bytes:Uint8Array,aad:string):Promise<PayloadCipher>=>keys?encryptBytes(keys.encKey,bytes,aad):
    Promise.resolve({v:0,raw:Buffer.from(bytes).toString("base64")});
  const {files}=await api<{files:Item[]}>("/vaults/"+encodeURIComponent(vault.id)+"/timeline");
  const byPath=new Map<string,Item>();
  for(const file of files) {
    const name=decoder.decode(await openBytes(keys?.encKey??null,file.pathCipher,"path:"+file.fileId));
    if (!safe(name)) continue;
    if (byPath.has(name)) throw Error("Ambiguous paths, resolve duplicates in Obsidian");
    byPath.set(name,file);
  }
  if (op==="list") return display([...byPath].filter(([p])=>p.toLowerCase().includes(path?.toLowerCase()??""))
    .map(([path,{rev,size,mtime}])=>({path,rev,size,mtime})));
  if(!path || !safe(path)) throw Error("Expected a visible relative vault path");
  const item=byPath.get(path);
  if (op==="create" && item) throw Error("File already exists");
  if (op!=="create" && !item) throw Error("File not found");
  const id=item?.fileId??(keys?await fileIdForPath(keys.idKey,path,vault.name):await plainFileId(vault.name,path));
  const object="/objects/"+id;
  async function read() {
    const data=await api<Body>(object+"?cumulative=1");
    if(data.vault!==vault!.name || data.rev!==item?.rev || data.contentMac!==item.contentMac) throw Error("File changed during read");
    let bytes=await openBytes(keys?.encKey??null,data.contentCipher,bodyAad(id));
    if (data.liveDelta) {
      if (await fingerprint(bytes)!==data.liveDelta.baseMac) throw Error("Invalid base");
      const delta=await openBytes(keys?.encKey??null,data.liveDelta.patchCipher,patchAad(id));
      bytes=applyPatch(bytes,delta,Math.min(data.size,MAX_FILE_BYTES));
    }
    if (bytes.length!==data.size || await fingerprint(bytes)!==item.contentMac) throw Error("File verification failed");
    return bytes;
  }
  if (op==="get") {
    const bytes=await read();
    console.error(JSON.stringify({path,rev:item!.rev,size:bytes.length}));
    if (arg) await writeFile(arg,bytes,{flag:"wx",mode:0o600});
    else process.stdout.write(bytes);
    return;
  }
  if (op==="history") return display(await api("/files/"+id+"/versions?vault="+encodeURIComponent(vault.id)));
  if (item && String(item.rev)!==(op==="delete"?arg:version)) throw Error("Stale or missing revision, read again");
  if (op==="delete" && version==="--confirm") {
    return display(await api("/deletions",{vault:vault.name,ids:[id],localCount:files.length-1,confirmed:true,expected:{[id]:item!.rev}}));
  }
  if (!["create","update","append"].includes(op)||!arg||(op==="create"&&version)) throw Error(help);
  if (op==="append"&&!canDelta(path)) throw Error("Append requires a text file");
  const addition=await input(arg);
  const bytes=op==="append"?Buffer.concat([await read(),addition]):addition;
  if (bytes.length>MAX_FILE_BYTES) throw Error("File too large");
  if (canDelta(path)) decoder.decode(bytes);
  const name=Buffer.from(path);
  const result=await api<{rev:number}>(object,{
    vault:vault.name,vaultId:vault.id,encoding:keys?"e2ee":"plain",size:bytes.length,mtime:Date.now(),
    pathCipher:await seal(name,"path:"+id),pathMac:await fingerprint(name),
    contentCipher:await seal(bytes,bodyAad(id)),contentMac:await fingerprint(bytes),
    parentRev:item?.rev??null,skipHistory:!canDelta(path),syncTrigger:"manual"
  },"PUT");
  display({path,rev:result.rev,size:bytes.length});
}
run().catch(e=>{console.error(JSON.stringify({error:e.message}));process.exitCode=1;});
