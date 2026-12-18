import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../cloudflare/worker.js", import.meta.url), "utf8");
const moduleUrl = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
const { getMediaRequirements } = await import(moduleUrl);

const xml = `<scene>
  <media uri="photo://one" type="image/jpeg"/>
  <media uri="video://two" type="video/mp4"/>
  <media uri="amproj:null" type="image/png"/>
  <media uri="null" type="video/mp4"/>
  <media uri="" type="image/jpeg"/>
  <media type="image/jpeg"/>
  <media uri="font://three" type="text/plain"/>
  <media uri="photo://one" type="image/png"/>
  <!-- <media uri="photo://commented" type="image/jpeg"/> -->
</scene>`;

assert.deepEqual(getMediaRequirements(xml), { photos: 1, videos: 1 });
assert.deepEqual(getMediaRequirements('<scene><media uri="null" type="image/jpeg"/></scene>'), { photos: 0, videos: 0 });
console.log("APHROVAA_WORKER_MEDIA_REQUIREMENTS_TEST: passed");
