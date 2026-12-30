import assert from "node:assert/strict";
import test from "node:test";
import { envelope } from "./src/cumulative";
import { plainMac, openBytes, contentMac, deriveKeys, plainFileId, fileIdForPath } from "./shared/src/crypto";
import { bodyAad, diffBytes, patchAad } from "./shared/src/patch";
import { copyFile, duplicateGroups, planFile, type Source, type Entry } from "./src/timeline-files";

for (const encrypted of [true,false]) test("clone rebases a verified history chain, encrypted=" + encrypted, async () => {
  const keys = encrypted ? await deriveKeys("this-is-an-isolated-test") : null;
  const path = "笔记/note.md", fileId = "c".repeat(64);
  const before = Buffer.from("生活".repeat(200)), latest = Buffer.concat([before,Buffer.from("！")]);
  const mac = keys ? await contentMac(keys.idKey,latest) : await plainMac(latest);
  const item: Entry = { fileId,rev:2,size:latest.length,mtime:20,source:"history",
    encoding:encrypted ? "e2ee":"plain",contentMac:mac, pathCipher:await envelope(keys,Buffer.from(path),"path:"+fileId) };
  const full = await envelope(keys,before,bodyAad(fileId));
  const delta = await envelope(keys,diffBytes(before,latest),patchAad(fileId));
  let sent=0;
  const ready = {
    keys,vaultName:"source",vaultId:"a",client:{
      listVersions:async()=>({versions:[
        {...item,kind:"delta",versionId:"v2",baseVersionId:"v1"},
        {...item,kind:"checkpoint",contentMac:"other",versionId:"v1"},
      ]}),
      versionDownloads:async(_id:string,_vault:string,ids:string[])=>({downloads:ids.map(versionId=>({versionId,fileId,url:versionId}))}),
      fetchCipher:async(id:string)=>id==="v2"?delta:full,
      putObject:async(id:string,payload:any)=>{
        sent++;
        assert.equal(id,keys?await fileIdForPath(keys.idKey,path,"copy"):await plainFileId("copy",path));
        assert.equal(payload.parentRev,null);
        assert.equal(payload.vaultId,"b");
        assert.equal(Buffer.from(await openBytes(keys?.encKey??null,payload.pathCipher,"path:"+id)).toString(),path);
        assert.deepEqual(Buffer.from(await openBytes(keys?.encKey??null,payload.contentCipher,bodyAad(id))),latest);
      },
    },
  } as unknown as Source;
  const plan = await planFile(ready,item);
  assert.deepEqual(plan.chain,["v1","v2"]);
  const target = {name:"copy",id:"b",encrypted};
  await copyFile(ready,target,plan);
  await assert.rejects(copyFile(ready,{...target,id:"a"},plan));
  await assert.rejects(copyFile(ready,target,{...plan,contentMac:"bad"}));
  const missing = await planFile(ready,{...item,contentMac:"expired"});
  assert.ok(missing.unavailable);
  await assert.rejects(copyFile(ready,target,missing));
  assert.equal(sent,1);
});

test("duplicate detection groups matching remote attachments, excludes config and notes",()=>{
  const files = ["a.pdf","b.png","c.md","d.canvas",".obsidian/theme.css"].map(path=>({
    path,fileId:path,source:"live" as const,rev:1,mtime:0,contentMac:"same",size:42,pathCipher:null,encoding:"plain" as const,
  }));
  assert.deepEqual(duplicateGroups([...files,{...files[0],size:44}],".obsidian"),[files.slice(0,2)]);
});

test("trash copy accepts exact tip only, does not keep MP4 history",async()=>{
  const bytes = Buffer.from([1,2,4]),fileId="a".repeat(64);
  const item:Entry={fileId,contentMac:await plainMac(bytes),pathCipher:await envelope(null,Buffer.from("clip.mp4"),""),rev:1,
    size:bytes.length,mtime:1,source:"trash",encoding:"plain"};
  let saved=false;
  const ready={keys:null,vaultId:"old",vaultName:"source",client:{
    timelineTrash:async()=>({...item,url:"trash"}),
    fetchCipher:async()=>envelope(null,bytes,""),
    putObject:async(_id:string,_payload:unknown,h:{skipHistory:boolean})=>{saved=h.skipHistory;},
  }} as unknown as Source;
  const plan=await planFile(ready,item);
  const target={id:"new",name:"copy",encrypted:false};
  await copyFile(ready,target,plan);
  assert.equal(saved,true);
  await assert.rejects(copyFile(ready,target,{...plan,contentMac:"stale"}));
});
