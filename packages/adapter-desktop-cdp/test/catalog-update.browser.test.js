import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { browserTest, png, workBuddyFixture } from "./media-fixtures.js";

for (const count of [0,199]) {
  browserTest("WorkBuddy updates one catalog identity with "+count+" existing rows",async t=>{
    const {page,dir}=await workBuddyFixture(t);
    const first=path.join(dir,"wallpaper.png");
    const second=path.join(dir,"v2.png");
    await fs.writeFile(second,png);
    const themes=Array.from({length:count},(_,i)=>({
      id:"local-"+i,name:"Local "+i,path:path.join(dir,i+".png"),type:"image",
    }));
    await page.evaluate(themes=>window.__bcRestoreState({themes}),themes);
    const apply=(file,version)=>page.evaluate(({file,version})=>window.__bcApplyBackgroundPath(file,{
      themeName:"Catalog "+version,
      provenance:{source:"hnnulwh",sourceSkinId:"skin-ijklmnop",sourceVersion:version},
    }),{file,version});
    const read=()=>page.evaluate(()=>JSON.parse(window.__bcPersistGet()));
    await apply(first,"v1");
    const before=await read();
    const id=before.activeThemeId;
    assert.ok(id);
    assert.equal((await page.evaluate(id=>window.__bcControlEditTheme(id,{
      name:"My copy",favorite:true,tags:["saved"],
    }),id)).ok,true);
    const old=await page.context().browser().newPage();
    await old.goto(page.url());
    await old.evaluate(async()=>{const img=new Image();img.src="wallpaper.png";document.body.append(img);await img.decode();});
    await apply(second,"v2");
    const after=await read();
    assert.equal(after.themes.length,count+1);
    assert.equal(after.activeThemeId,id);
    const row=after.themes.find(t=>t.id===id);
    assert.equal(row.path,second);
    assert.equal(row.provenance.sourceVersion,"v2");
    assert.equal(row.favorite,true);
    assert.deepEqual(row.tags,["saved"]);
    assert.equal(row.name,"My copy");
    assert.equal(await old.locator("img").last().evaluate(img=>img.naturalWidth),1);
    assert.deepEqual(await fs.readFile(first),png);
  });
}
