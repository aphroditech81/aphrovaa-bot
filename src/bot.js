
const { Bot } = require("grammy");

const token = process.env.BOT_TOKEN;

if (!token) {
  throw new Error("BOT_TOKEN belum diatur!");
}

const bot = new Bot(token);

bot.command("start", async (ctx) => {
  await ctx.reply(
    "💜 Selamat datang di APHROVAA!\n\n" +
    "Automatic Preset Video Editor\n\n" +
    "Kirim preset XML atau link preset untuk memulai."
  );
});

bot.command("help", async (ctx) => {
  await ctx.reply(
    "📌 MENU APHROVAA\n\n" +
    "/start - Mulai bot\n" +
    "/help - Bantuan\n\n" +
    "Fitur:\n" +
    "• Import XML\n" +
    "• Import link preset\n" +
    "• Upload foto/video"
  );
});

bot.on("message:document", async (ctx) => {
  const file = ctx.message.document;

  if (file.file_name?.toLowerCase().endsWith(".xml")) {
    await ctx.reply(
      "✅ File XML diterima!\n\n" +
      "Sekarang kirim foto atau video yang ingin diedit."
    );
  } else {
    await ctx.reply("⚠️ Kirim file preset berformat XML.");
  }
});

bot.on("message:text", async (ctx) => {
  const text = ctx.message.text;

  if (text.startsWith("http://") || text.startsWith("https://")) {
    await ctx.reply("🔗 Link diterima! Pemeriksaan preset akan disiapkan.");
  }
});

bot.start();
console.log("APHROVAA is running!");
    
