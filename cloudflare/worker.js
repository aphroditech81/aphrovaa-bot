const MAX_XML_BYTES = 10 * 1024 * 1024;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

export function getMediaRequirements(xml) {
  const found = new Map();
  const source = xml.replace(/<!--[\s\S]*?-->/g, "");
  for (const match of source.matchAll(/<media\b([^>]*)\/?\s*>/gi)) {
    const attrs = match[1];
    const type = (attrs.match(/\btype=["']([^"']+)["']/i)?.[1] || "").toLowerCase();
    const rawUri = attrs.match(/\buri=["']([^"']*)["']/i)?.[1] || "";
    const uri = rawUri.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
    if (!uri || uri.toLowerCase() === "null" || uri.toLowerCase() === "amproj:null") continue;
    if (type.startsWith("image/") || type.startsWith("video/")) {
      found.set(uri, type.startsWith("video/") ? "video" : "photo");
    }
  }
  const values = [...found.values()];
  return { photos: values.filter(v => v === "photo").length, videos: values.filter(v => v === "video").length };
}

async function acquireChatMediaLock(bucket, chatId) {
  const key = "locks/media:" + chatId;
  const owner = crypto.randomUUID();
  const leaseMs = 5 * 60 * 1000;

  for (let attempt = 0; attempt < 50; attempt++) {
    const current = await bucket.get(key);
    const next = JSON.stringify({ owner, expiresAt: Date.now() + leaseMs });
    if (!current) {
      const created = await bucket.put(key, next, { onlyIf: { etagDoesNotMatch: "*" } });
      if (created) return () => releaseChatMediaLock(bucket, key, owner);
    } else {
      let lock;
      try { lock = await current.json(); } catch { lock = null; }
      if (!lock || !lock.owner || Number(lock.expiresAt || 0) <= Date.now()) {
        const claimed = await bucket.put(key, next, { onlyIf: { etagMatches: current.etag } });
        if (claimed) return () => releaseChatMediaLock(bucket, key, owner);
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for another media upload to finish");
}

async function releaseChatMediaLock(bucket, key, owner) {
  const current = await bucket.get(key);
  if (!current) return;
  let lock;
  try { lock = await current.json(); } catch { return; }
  if (lock?.owner !== owner) return;
  await bucket.put(key, JSON.stringify({ owner: "", expiresAt: 0 }), {
    onlyIf: { etagMatches: current.etag }
  });
}

async function telegramWebhookSecret(setupSecret) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(setupSecret));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__job/")) {
      const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
      const json = (data, status=200) => Response.json(data, { status });
      if (!env.PRESETS || !env.APHROVAA_R2 || !env.WEBHOOK_SETUP_SECRET) return json({error:"Worker bindings missing"},500);
      if (url.pathname === "/__job/start" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return json({error:"Invalid JSON"},400); }
        const ticket = String(body.ticket || "");
        if (!ticket || ticket.length > 100) return json({error:"Invalid ticket"},400);
        const chatId = await env.PRESETS.get("render-ticket:" + ticket);
        if (!chatId) return json({error:"Ticket expired or already used"},401);
        await env.PRESETS.delete("render-ticket:" + ticket);
        const session = crypto.randomUUID() + crypto.randomUUID();
        await env.PRESETS.put("render-session:" + session, chatId, { expirationTtl: 7200 });
        return json({session,chat_id:chatId});
      }
      const auth = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i,"");
      const chatId = url.searchParams.get("chat_id") || "";
      const sessionChat = auth ? await env.PRESETS.get("render-session:" + auth) : null;
      if (!sessionChat || !chatId || sessionChat !== chatId) return json({error:"Unauthorized"},401);
      if (url.pathname === "/__job/manifest" && request.method === "GET") {
        const requirements = JSON.parse(await env.PRESETS.get("media-requirements:" + chatId) || '{"photos":0,"videos":0}');
        const counts = JSON.parse(await env.PRESETS.get("media-counts:" + chatId) || '{"photos":0,"videos":0}');
        return json({chat_id:chatId,requirements,counts});
      }
      if (url.pathname === "/__job/preset" && request.method === "GET") {
        const object = await env.APHROVAA_R2.get("presets/" + chatId + "/preset.xml");
        if (!object) return json({error:"Preset XML not found"},404);
        return new Response(object.body,{headers:{"content-type":"application/xml"}});
      }
      if (url.pathname === "/__job/media" && request.method === "GET") {
        const kind = url.searchParams.get("kind");
        const index = Number(url.searchParams.get("index"));
        if (!["photo","video"].includes(kind) || !Number.isInteger(index) || index < 1 || index > 20) return json({error:"Invalid media selector"},400);
        const ext = kind === "video" ? "mp4" : "jpg";
        const object = await env.APHROVAA_R2.get("jobs/" + chatId + "/input-" + kind + "-" + index + "." + ext);
        if (!object) return json({error:"Media not found"},404);
        return new Response(object.body,{headers:{"content-type":kind === "video" ? "video/mp4" : "image/jpeg"}});
      }
      if (url.pathname === "/__job/progress" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return json({error:"Invalid JSON"},400); }
        const messageText = String(body.text || "🎬 Render sedang berjalan...").slice(0,3500);
        const messageId = await env.PRESETS.get("render-message:" + chatId);
        const method = messageId ? "editMessageText" : "sendMessage";
        const payload = messageId ? {chat_id:chatId,message_id:Number(messageId),text:messageText} : {chat_id:chatId,text:messageText};
        const sent = await fetch("https://api.telegram.org/bot" + token + "/" + method,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)});
        const data = await sent.json();
        if (!data.ok) return json({error:data.description || "Telegram progress update failed"},502);
        if (!messageId && data.result?.message_id) await env.PRESETS.put("render-message:" + chatId,String(data.result.message_id),{expirationTtl:86400});
        return json({ok:true});
      }
      if (url.pathname === "/__job/result" && request.method === "POST") {
        const bytes = await request.arrayBuffer();
        if (!bytes.byteLength) return json({error:"Empty MP4"},400);
        const key = "jobs/" + chatId + "/output.mp4";
        await env.APHROVAA_R2.put(key,bytes,{httpMetadata:{contentType:"video/mp4"},customMetadata:{chatId,source:"github-actions-render"}});
        const form = new FormData();
        form.append("chat_id",chatId);
        form.append("caption","💜 APHROVAA selesai merender preset kamu!");
        form.append("supports_streaming","true");
        form.append("video",new Blob([bytes],{type:"video/mp4"}),"aphrovaa.mp4");
        const sent = await fetch("https://api.telegram.org/bot" + token + "/sendVideo",{method:"POST",body:form});
        const data = await sent.json();
        if (!data.ok) {
          const messageId = await env.PRESETS.get("render-message:" + chatId);
          if (messageId) await fetch("https://api.telegram.org/bot" + token + "/editMessageText",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:chatId,message_id:Number(messageId),text:"❌ MP4 sudah dibuat, tetapi Telegram gagal mengirim video: " + String(data.description || "unknown error").slice(0,500)})});
          return json({error:data.description || "Telegram sendVideo failed",stored:key},502);
        }
        await env.PRESETS.put("state:" + chatId,"rendered");
        const messageId = await env.PRESETS.get("render-message:" + chatId);
        if (messageId) await fetch("https://api.telegram.org/bot" + token + "/deleteMessage",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:chatId,message_id:Number(messageId)})});
        await env.PRESETS.delete("render-message:" + chatId);
        return json({ok:true,key});
      }
      if (url.pathname === "/__job/fail" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { body = {}; }
        const messageId = await env.PRESETS.get("render-message:" + chatId);
        await env.PRESETS.put("state:" + chatId,"render_failed");
        const failure = "❌ Render gagal: " + String(body.error || "Unknown error").slice(0,700);
        if (messageId) await fetch("https://api.telegram.org/bot" + token + "/editMessageText",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:chatId,message_id:Number(messageId),text:failure})});
        else await fetch("https://api.telegram.org/bot" + token + "/sendMessage",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:chatId,text:failure})});
        return json({ok:true});
      }
      return json({error:"Not found"},404);
    }
    if (url.pathname === "/__setup" && request.method === "GET") {
      if (!env.WEBHOOK_SETUP_SECRET || url.searchParams.get("key") !== env.WEBHOOK_SETUP_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
      if (!token) return Response.json({ ok: false, stage: "getMe", description: "TELEGRAM_BOT_TOKEN is empty" }, { status: 500 });
      const check = await fetch(`https://api.telegram.org/bot${token}/getMe`);
      const identity = await check.json();
      if (!identity.ok) return Response.json({ ok: false, stage: "getMe", error_code: identity.error_code || check.status, description: identity.description || "Telegram token check failed" }, { status: 502 });
      const webhookUrl = "https://aphrovaa-bot.aphroditecy18.workers.dev/";
      const result = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          allowed_updates: ["message"],
          secret_token: await telegramWebhookSecret(env.WEBHOOK_SETUP_SECRET)
        })
      });
      const data = await result.json();
      if (data.ok) {
        await env.PRESETS.put("telegram-webhook-secret", await telegramWebhookSecret(env.WEBHOOK_SETUP_SECRET));
      }
      return Response.json({ ok: Boolean(data.ok), stage: "setWebhook", bot: identity.result?.username || null, error_code: data.error_code || null, description: data.description || "Webhook request completed" }, { status: data.ok ? 200 : 502 });
    }
    if (request.method === "GET") return new Response("APHROVAA BOT ONLINE 💜");
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (url.pathname !== "/") return new Response("Not Found", { status: 404 });

    const configuredWebhookSecret = await env.PRESETS.get("telegram-webhook-secret");
    const suppliedWebhookSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    // Keep an existing webhook alive during the one-time secret migration.
    // Once /__setup successfully updates Telegram, every webhook update must
    // carry the configured Telegram secret header.
    if (configuredWebhookSecret && suppliedWebhookSecret !== configuredWebhookSecret) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update;
    try { update = await request.json(); }
    catch { return new Response("Bad Request", { status: 400 }); }

    const message = update?.message;
    if (!message?.chat?.id) return new Response("OK");
    const chatId = String(message.chat.id);
    const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
    if (!token || !env.PRESETS || !env.APHROVAA_R2) return new Response("Worker bindings missing", { status: 500 });

    const send = async (text) => {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: message.chat.id, text })
      });
      if (!r.ok) console.error("Telegram sendMessage failed", r.status);
    };

    const command = (message.text || "").trim().split(/\s+/)[0].split("@")[0].toLowerCase();
    if (command === "/start") {
      await send("💜 Selamat datang di APHROVAA!\n\nKirim preset XML atau link Alight Motion. Setelah itu kirim foto/video yang ingin dipakai.");
      return new Response("OK");
    }
    if (command === "/render") {
      const state = await env.PRESETS.get("state:" + chatId);
      const type = await env.PRESETS.get("preset-type:" + chatId);
      if (type !== "xml") {
        await send("⚠️ Render otomatis membutuhkan file preset XML. Link Alight Motion belum bisa dikonversi otomatis.");
        return new Response("OK");
      }
      // Recalculate from stored XML so older presets do not retain counts
      // that included empty amproj:null media slots.
      const presetXml = await env.PRESETS.get("preset:" + chatId);
      if (!presetXml) {
        await send("❌ File preset XML tidak ditemukan. Kirim ulang file XML.");
        return new Response("OK");
      }
      const requirements = getMediaRequirements(presetXml);
      await env.PRESETS.put("media-requirements:" + chatId, JSON.stringify(requirements));
      const counts = JSON.parse(await env.PRESETS.get("media-counts:" + chatId) || '{"photos":0,"videos":0}');
      if (requirements.photos + requirements.videos === 0) {
        await send("⚠️ Preset XML tidak memiliki media foto/video yang bisa dirender.");
        return new Response("OK");
      }
      if (Number(counts.photos || 0) < Number(requirements.photos || 0) || Number(counts.videos || 0) < Number(requirements.videos || 0)) {
        await send("⚠️ Media belum lengkap. Kirim semua foto/video yang diminta preset dulu.");
        return new Response("OK");
      }
      const ghToken = (env.GITHUB_ACTIONS_TOKEN || "").trim();
      if (!ghToken) {
        await send("❌ GITHUB_ACTIONS_TOKEN belum terpasang.");
        return new Response("OK");
      }
      const ticket = crypto.randomUUID();
      await env.PRESETS.put("render-ticket:" + ticket, chatId, { expirationTtl: 1800 });
      const dispatch = await fetch("https://api.github.com/repos/aphroditech81/aphrovaa-bot/actions/workflows/render.yml/dispatches", {
        method:"POST",
        headers:{"Accept":"application/vnd.github+json","Authorization":"Bearer " + ghToken,"X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json","User-Agent":"APHROVAA-Worker"},
        body:JSON.stringify({ref:"main",inputs:{ticket}})
      });
      if (dispatch.status === 204) {
        await env.PRESETS.put("state:" + chatId,"render_queued");
        const sent = await fetch("https://api.telegram.org/bot" + token + "/sendMessage",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:message.chat.id,text:"🎬 Render dimulai!\n\n⏳ Menyiapkan preset dan media..."})});
        const data = await sent.json();
        if (data.ok && data.result?.message_id) await env.PRESETS.put("render-message:" + chatId,String(data.result.message_id),{expirationTtl:86400});
      } else {
        await env.PRESETS.delete("render-ticket:" + ticket);
        const detail = (await dispatch.text()).slice(0,250);
        console.error("Manual render dispatch failed",dispatch.status,detail);
        await send("❌ Gagal memulai render (GitHub HTTP " + dispatch.status + ").");
      }
      return new Response("OK");
    }

    if (command === "/testgithub") {
      const ghToken = (env.GITHUB_ACTIONS_TOKEN || "").trim();
      if (!ghToken) {
        await send("❌ GITHUB_ACTIONS_TOKEN belum terpasang.");
        return new Response("OK");
      }
      const dispatch = await fetch("https://api.github.com/repos/aphroditech81/aphrovaa-bot/actions/workflows/render.yml/dispatches", {
        method: "POST",
        headers: {
          "Accept": "application/vnd.github+json",
          "Authorization": `Bearer ${ghToken}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "APHROVAA-Worker"
        },
        body: JSON.stringify({ ref: "main" })
      });
      if (dispatch.status === 204) {
        await send("✅ GitHub Actions berhasil dipanggil! Workflow render sudah masuk antrean. Cek Actions di GitHub untuk status build.");
      } else {
        const detail = (await dispatch.text()).slice(0, 500);
        console.error("GitHub dispatch failed", dispatch.status, detail);
        await send(`❌ Gagal memanggil GitHub Actions (HTTP ${dispatch.status}). Periksa token dan permission Actions: Read and write.`);
      }
      return new Response("OK");
    }

    if (command === "/help") {
      await send("📌 APHROVAA\n/start — mulai\n/render — render ulang preset XML yang media-nya sudah lengkap\n/help — bantuan\n\nFormat preset: file .xml atau link Alight Motion. Media: foto/video Telegram (maks. 20 MB).");
      return new Response("OK");
    }

    if (message.document) {
      const doc = message.document;
      if (!(doc.file_name || "").toLowerCase().endsWith(".xml")) {
        await send("⚠️ Untuk preset file, kirim format .xml ya.");
        return new Response("OK");
      }
      if (doc.file_size && doc.file_size > MAX_XML_BYTES) {
        await send("⚠️ XML terlalu besar. Maksimal 10 MB.");
        return new Response("OK");
      }
      const infoRes = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(doc.file_id)}`);
      const info = await infoRes.json();
      if (!info.ok || !info.result?.file_path) {
        await send("❌ Gagal mengambil file XML dari Telegram.");
        return new Response("OK");
      }
      const fileRes = await fetch(`https://api.telegram.org/file/bot${token}/${info.result.file_path}`);
      if (!fileRes.ok) {
        await send("❌ Gagal mengunduh XML.");
        return new Response("OK");
      }
      const bytes = await fileRes.arrayBuffer();
      if (bytes.byteLength > MAX_XML_BYTES) {
        await send("⚠️ XML melebihi batas 10 MB.");
        return new Response("OK");
      }
      const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "").trim();
      if (!xml.startsWith("<") || !/<[^>]+>/.test(xml)) {
        await send("⚠️ Isi file bukan XML yang valid.");
        return new Response("OK");
      }
      await env.APHROVAA_R2.put(`presets/${chatId}/preset.xml`, bytes, {
        httpMetadata: { contentType: "application/xml" },
        customMetadata: { chatId, source: "telegram-xml", fileName: doc.file_name || "preset.xml" }
      });
      await env.PRESETS.put(`preset:${chatId}`, xml);
      await env.PRESETS.put(`preset-type:${chatId}`, "xml");
      const requirements = getMediaRequirements(xml);
      await env.PRESETS.put(`media-requirements:${chatId}`, JSON.stringify(requirements));
      await env.PRESETS.put(`media-counts:${chatId}`, JSON.stringify({ photos: 0, videos: 0 }));
      await env.PRESETS.put(`state:${chatId}`, "waiting_media");
      const detail = `\n\nPreset membutuhkan ${requirements.photos} foto dan ${requirements.videos} video. Kirim semua media yang diminta, boleh satu per satu atau sebagai album.`;
      await send("✅ PRESET XML TERSIMPAN!" + detail + "\n\nAPHROVAA akan menghitung sampai semua media lengkap. 💜");
      return new Response("OK");
    }

    if (message.text) {
      const raw = message.text.trim();
      if (/^https?:\/\//i.test(raw)) {
        let url;
        try { url = new URL(raw); } catch {
          await send("⚠️ Link tidak valid.");
          return new Response("OK");
        }
        const host = url.hostname.toLowerCase();
        const isAlight = host === "alight.link" || host === "www.alight.link" ||
          host === "alightcreative.com" || host === "www.alightcreative.com" ||
          host.endsWith(".page.link");
        if (!isAlight) {
          await send("⚠️ Link belum dikenali. Kirim link Alight Motion atau file XML.");
          return new Response("OK");
        }
        await env.PRESETS.put(`preset-link:${chatId}`, url.toString());
        await env.PRESETS.put(`preset-type:${chatId}`, "alight-link");
        await env.PRESETS.put(`state:${chatId}`, "link_saved");
        await send("🔗 LINK ALIGHT MOTION TERDETEKSI & TERSIMPAN.\n\nCatatan: link Alight Motion adalah Project Package untuk diimpor melalui aplikasi. Belum ada API publik resmi untuk mengubahnya menjadi XML di server, jadi konversi otomatis link → XML belum aktif.\n\nKirim foto/video untuk disimpan sebagai bahan edit.");
        return new Response("OK");
      }
    }

    if (message.photo || message.video) {
      const releaseMediaLock = await acquireChatMediaLock(env.APHROVAA_R2, chatId);
      try {
      const updateKey = Number.isInteger(update.update_id) ? "telegram-media-update:" + update.update_id : null;
      if (updateKey && await env.PRESETS.get(updateKey)) return new Response("OK");
      const state = await env.PRESETS.get(`state:${chatId}`);
      if (state !== "waiting_media") {
        await send("Kirim preset XML atau link Alight Motion dulu, baru kirim foto/video ya.");
        return new Response("OK");
      }
      const isVideo = Boolean(message.video);
      const requirements = JSON.parse(await env.PRESETS.get(`media-requirements:${chatId}`) || '{"photos":1,"videos":0}');
      const counts = JSON.parse(await env.PRESETS.get(`media-counts:${chatId}`) || '{"photos":0,"videos":0}');
      const kind = isVideo ? "videos" : "photos";
      const required = Number(requirements[kind] || 0);
      if (counts[kind] >= required) {
        await send(isVideo ? "⚠️ Jumlah video sudah cukup. Kirim foto yang masih kurang." : "⚠️ Jumlah foto sudah cukup. Kirim video yang masih kurang.");
        return new Response("OK");
      }
      const media = message.video || message.photo[message.photo.length - 1];
      if (media.file_size && media.file_size > MAX_MEDIA_BYTES) {
        await send("⚠️ Media terlalu besar. Maksimal 20 MB.");
        return new Response("OK");
      }
      const infoRes = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(media.file_id)}`);
      const info = await infoRes.json();
      if (!info.ok || !info.result?.file_path) {
        await send("❌ Gagal mengambil media dari Telegram.");
        return new Response("OK");
      }
      const fileRes = await fetch(`https://api.telegram.org/file/bot${token}/${info.result.file_path}`);
      if (!fileRes.ok) {
        await send("❌ Gagal mengunduh media.");
        return new Response("OK");
      }
      const bytes = await fileRes.arrayBuffer();
      if (bytes.byteLength > MAX_MEDIA_BYTES) {
        await send("⚠️ Media melebihi batas 20 MB.");
        return new Response("OK");
      }
      const index = counts[kind] + 1;
      const ext = isVideo ? "mp4" : "jpg";
      const key = `jobs/${chatId}/input-${isVideo ? "video" : "photo"}-${index}.${ext}`;
      await env.APHROVAA_R2.put(key, bytes, {
        httpMetadata: { contentType: isVideo ? (message.video.mime_type || "video/mp4") : "image/jpeg" },
        customMetadata: { chatId, fileUniqueId: media.file_unique_id || "", mediaType: isVideo ? "video" : "photo", index: String(index) }
      });
      counts[kind] = index;
      await env.PRESETS.put(`media-counts:${chatId}`, JSON.stringify(counts));
      if (updateKey) await env.PRESETS.put(updateKey, "1", { expirationTtl: 86400 });
      const remainingPhotos = Math.max(0, Number(requirements.photos || 0) - counts.photos);
      const remainingVideos = Math.max(0, Number(requirements.videos || 0) - counts.videos);
      if (!remainingPhotos && !remainingVideos) {
        await env.PRESETS.put("state:" + chatId, "render_queued");
        const ticket = crypto.randomUUID();
        await env.PRESETS.put("render-ticket:" + ticket, chatId, { expirationTtl: 1800 });
        const ghToken = (env.GITHUB_ACTIONS_TOKEN || "").trim();
        if (!ghToken) {
          await env.PRESETS.put("state:" + chatId, "media_saved");
          await send("❌ Media lengkap, tetapi GitHub Actions belum terhubung.");
          return new Response("OK");
        }
        const dispatch = await fetch("https://api.github.com/repos/aphroditech81/aphrovaa-bot/actions/workflows/render.yml/dispatches", {
          method:"POST",
          headers:{"Accept":"application/vnd.github+json","Authorization":"Bearer " + ghToken,"X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json","User-Agent":"APHROVAA-Worker"},
          body:JSON.stringify({ref:"main",inputs:{ticket}})
        });
        if (dispatch.status === 204) {
          const sent = await fetch("https://api.telegram.org/bot" + token + "/sendMessage",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:message.chat.id,text:"🎬 Semua media sudah lengkap! APHROVAA sedang menyiapkan render...\n\n⏳ Menyiapkan preset dan media."})});
          const data = await sent.json();
          if (data.ok && data.result?.message_id) await env.PRESETS.put("render-message:" + chatId,String(data.result.message_id),{expirationTtl:86400});
        } else {
          await env.PRESETS.delete("render-ticket:" + ticket);
          await env.PRESETS.put("state:" + chatId, "media_saved");
          const detail = (await dispatch.text()).slice(0,300);
          console.error("Render workflow dispatch failed",dispatch.status,detail);
          await send("❌ Gagal memulai render (GitHub HTTP " + dispatch.status + "). Media tetap tersimpan.");
        }
      } else {
        const left = [];
        if (remainingPhotos) left.push(`${remainingPhotos} foto lagi`);
        if (remainingVideos) left.push(`${remainingVideos} video lagi`);
        await send(`✅ ${isVideo ? "Video" : "Foto"} ${index} berhasil disimpan.\n\nProgress: foto ${counts.photos}/${requirements.photos}, video ${counts.videos}/${requirements.videos}.\nMasih perlu: ${left.join(" dan ")}.`);
      }
      return new Response("OK");
      } finally {
        try { await releaseMediaLock(); }
        catch (error) { console.error("Media upload lock release failed", error); }
      }
    }

    return new Response("OK");
  }
};
