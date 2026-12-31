// Test helper: two ordinary installers using isolated media and an offline catalog.
import { once } from "node:events";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [moduleFile, dataDir, id] = process.argv.slice(2);
  const {installApprovedSkinToStateHost}=await import(pathToFileURL(moduleFile));
  const rename=fsp.rename.bind(fsp);
  fsp.rename=async (a,b)=>{
    if (b===path.join(dataDir,'themes','.online-install-journal.json')) {
      const hold=once(process,'message');
      process.send('journal temp ready'); await hold;
    }
    return rename(a,b);
  };
  const png=Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"+"0000008074455874436f6d6d656e7400"+"61".repeat(120)+"000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082","hex");
  const fetchImpl=async u=>{
    const isImage=String(u).endsWith('/image');
    const skin={id, name:'fixture',type:'image',status:'approved',updatedAt:'2026-12-24T00:00:00.000Z'};
    return new Response(isImage?png:JSON.stringify({skin}),{headers:{'content-type':isImage?'image/png':'application/json'}});
  };
  let err;
  try{await installApprovedSkinToStateHost({dataDir,skinId:id,requestId:id,fetchImpl,apply:async()=>{throw Error('acknowledgement not available')}})}
  catch(e){err=e}
  if(!err?.recoveryPending) {
    if(!/Another online install/.test(err?.message)) throw err || Error('no pending response');
    process.send('busy'); process.disconnect();
  } else {
    process.send('pending'); process.disconnect();
  }
