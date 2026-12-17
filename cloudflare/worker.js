const MAX_XML_BYTES = 10 * 1024 * 1024;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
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
        body: JSON.stringify({ url: webhookUrl, allowed_updates: ["message"] })
      });
      const data = await result.json();
      return Response.json({ ok: Boolean(data.ok), stage: "setWebhook", bot: identity.result?.username || null, error_code: data.error_code || null, description: data.description || "Webhook request completed" }, { status: data.ok ? 200 : 502 });
    }
    if (request.method === "GET") return new Response("APHROVAA BOT ONLINE 💜");
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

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
    if (command === "/help") {
      await send("📌 APHROVAA\n/start — mulai\n/help — bantuan\n\nFormat preset: file .xml atau link Alight Motion. Media: foto/video Telegram (maks. 20 MB).");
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
      await env.PRESETS.put(`state:${chatId}`, "waiting_media");
      await send("✅ PRESET XML TERSIMPAN!\n\nSekarang kirim foto atau video yang mau dipakai. 💜");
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
        await env.PRESETS.put(`state:${chatId}`, "waiting_media");
        await send("🔗 LINK ALIGHT MOTION TERDETEKSI & TERSIMPAN.\n\nCatatan: link Alight Motion adalah Project Package untuk diimpor melalui aplikasi. Belum ada API publik resmi untuk mengubahnya menjadi XML di server, jadi konversi otomatis link → XML belum aktif.\n\nKirim foto/video untuk disimpan sebagai bahan edit.");
        return new Response("OK");
      }
    }

    if (message.photo || message.video) {
      const state = await env.PRESETS.get(`state:${chatId}`);
      if (state !== "waiting_media") {
        await send("Kirim preset XML atau link Alight Motion dulu, baru kirim foto/video ya.");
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
      const isVideo = Boolean(message.video);
      const ext = isVideo ? "mp4" : "jpg";
      const key = `jobs/${chatId}/input.${ext}`;
      await env.APHROVAA_R2.put(key, bytes, {
        httpMetadata: { contentType: isVideo ? (message.video.mime_type || "video/mp4") : "image/jpeg" },
        customMetadata: { chatId, fileUniqueId: media.file_unique_id || "", mediaType: isVideo ? "video" : "photo" }
      });
      await env.PRESETS.put(`media:${chatId}`, key);
      await env.PRESETS.put(`state:${chatId}`, "media_saved");
      await send("✅ MEDIA BERHASIL DISIMPAN DI STORAGE APHROVAA! 💜\n\nPipeline render otomatis belum tersambung ke runner GitHub Actions, jadi MP4 belum bisa dibuat dari chat ini. File preset dan media sudah tersimpan.");
      return new Response("OK");
    }

    return new Response("OK");
  }
};
