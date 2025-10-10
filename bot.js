require("dotenv").config();
const { Telegraf } = require("telegraf");
const puppeteer = require("puppeteer");
const fetch = require("node-fetch");

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error("❌ Missing BOT_TOKEN in .env");
  process.exit(1);
}

const TARGET_CHAT_ID = -1002776167410;
const LOG_CHANNEL_ID = -1002941317670;

const KAKOBUY_AFFCODE = "brmrb";
const CNFANS_REF = "2424763";
const SPREADSHEET_LINK = "https://docs.google.com/spreadsheets/d/1SIKv-cqkdWCB8omvMRk9Xc8qwEwFNa7Z0ZLbv1YrIEc/edit?gid=0#gid=0";
const TIKTOK_LINK = "https://www.tiktok.com/@oxy.man7";
const MORE_PRODUCTS_LINK = "https://ownpanda.store/?code=oxybih";

const bot = new Telegraf(BOT_TOKEN);
const userSession = {};
const PHOTO_WAIT = 3000;
const dailyUsage = {};
let channelAdmins = [];

// --- Daily usage tracker ---
function getTrackingDate() {
  const now = new Date();
  const shifted = new Date(now.getTime() - 8 * 60 * 60 * 1000);
  return shifted.toISOString().split("T")[0];
}

function incrementUsage(userId, displayName) {
  const day = getTrackingDate();
  if (!dailyUsage[day]) dailyUsage[day] = {};
  dailyUsage[day][userId] = (dailyUsage[day][userId] || 0) + 1;

  const count = dailyUsage[day][userId];
  bot.telegram
    .sendMessage(LOG_CHANNEL_ID, `📝 ${displayName} used /msg (${count}/10 today)`)
    .catch(() => null);

  if (count === 11) {
    bot.telegram
      .sendMessage(LOG_CHANNEL_ID, `⚠️ ${displayName} exceeded 10 daily uses!`)
      .catch(() => null);
  }
}

setInterval(() => {
  const today = getTrackingDate();
  for (const d in dailyUsage) if (d !== today) delete dailyUsage[d];
}, 6 * 3600 * 1000);

// --- Refresh admins every hour ---
async function refreshChannelAdmins() {
  try {
    const admins = await bot.telegram.getChatAdministrators(TARGET_CHAT_ID);
    channelAdmins = admins.map((a) => a.user.id);
    console.log("✅ Admins refreshed:", channelAdmins.length);
  } catch (err) {
    console.error("Admin refresh failed:", err.message);
  }
}
refreshChannelAdmins();
setInterval(refreshChannelAdmins, 3600 * 1000);

// --- Commands ---
bot.start(async (ctx) => {
  await ctx.replyWithMarkdown(`
👋 **Welcome to OxyMan Bot!**

🛍️ *How to use:*
1️⃣ Type /msg  
2️⃣ Send a Weidian product link  
3️⃣ Enter product name or "no"  
4️⃣ Send up to 6 product photos

🔗 [Spreadsheet](${SPREADSHEET_LINK})
⭐️ [More Products](${MORE_PRODUCTS_LINK})
🎬 [TikTok](${TIKTOK_LINK})
`);
});

bot.command("faq", async (ctx) => {
  await ctx.replyWithMarkdown(`
❓ **FAQ**
• *Supported links:* Only Weidian  
• *Usage limit:* 10 /msg per day  
• *Conversions:* ¥CNY → $USD  
• *More deals:* See welcome message  
`);
});

bot.command("msg", async (ctx) => {
  const userId = ctx.from.id;
  const displayName = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name;
  incrementUsage(userId, displayName);

  userSession[userId] = { step: "awaiting_link", photos: [], link: "", productName: null, timer: null };
  await ctx.reply("🔗 Please send the product link (Weidian only).");
});

// --- Text handler ---
bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const session = userSession[userId];
  if (!session) return;

  if (session.step === "awaiting_link") {
    const link = ctx.message.text.trim();
    if (!/weidian\.com/.test(link)) return ctx.reply("❌ Invalid link. Send a Weidian link.");

    session.link = link;
    session.step = "awaiting_product_name";
    await ctx.reply("📝 Enter the product name (or type 'no' to skip).");
    return;
  }

  if (session.step === "awaiting_product_name") {
    const input = ctx.message.text.trim();
    session.productName = input.toLowerCase() === "no" ? null : input;
    session.step = "awaiting_photos";
    await ctx.reply("🖼️ Send up to 6 photos. I'll wait a few seconds after your last photo before posting.");
  }
});

// --- Photo handler ---
bot.on("photo", async (ctx) => {
  const userId = ctx.from.id;
  const session = userSession[userId];
  if (!session || session.step !== "awaiting_photos") return;

  const fileId = ctx.message.photo.pop().file_id;
  if (session.photos.length < 6) session.photos.push(fileId);

  if (session.timer) clearTimeout(session.timer);
  session.timer = setTimeout(async () => {
    try {
      const outputMessage = await buildOutput(session.link, session.productName || "Product");
      const media = session.photos.map((id, idx) => ({
        type: "photo",
        media: id,
        caption: idx === 0 ? outputMessage : undefined,
        parse_mode: "Markdown",
      }));

      await bot.telegram.sendMediaGroup(ctx.chat.id, media);
      if (channelAdmins.includes(ctx.from.id)) {
        await bot.telegram.sendMediaGroup(TARGET_CHAT_ID, media);
      }
    } catch (err) {
      console.error("❌ Media group send failed:", err.message);
    } finally {
      delete userSession[userId];
    }
  }, PHOTO_WAIT);
});

// --- Helpers ---
function extractProductID(url) {
  const match = url.match(/itemID=(\d+)/);
  return match ? match[1] : null;
}

function generateLinks(id) {
  return {
    cnfans: `https://cnfans.com/product?platform=WEIDIAN&id=${id}&ref=${CNFANS_REF}`,
    kakobuy: `https://www.kakobuy.com/item/details?url=https%3A%2F%2Fweidian.com%2Fitem.html%3FitemID%3D${id}&affcode=${KAKOBUY_AFFCODE}`,
  };
}

async function extractPrice(url) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const browser = await puppeteer.launch({
        headless: true,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.waitForSelector("span.cur-price.wd-theme__price", { timeout: 5000 });
      const priceCNY = await page.$eval("span.cur-price.wd-theme__price", (el) =>
        parseFloat(el.textContent.replace(/[^\d.]/g, ""))
      );
      await browser.close();
      return priceCNY;
    } catch (err) {
      console.warn(`⚠️ Price extraction attempt ${attempt} failed: ${err.message}`);
      if (attempt === 2) return null;
    }
  }
}

async function convertCNYtoUSD(cny) {
  const fallbackRate = 0.14;
  try {
    const res = await fetch("https://open.er-api.com/v6/latest/CNY");
    const data = await res.json();
    return (cny * (data?.rates?.USD || fallbackRate)).toFixed(2);
  } catch {
    return (cny * fallbackRate).toFixed(2);
  }
}

async function buildOutput(link, productName) {
  const id = extractProductID(link);
  const links = generateLinks(id);
  let priceCNY = 200;
  let priceUSD = (200 * 0.14).toFixed(2);

  const price = await extractPrice(link);
  if (price) {
    priceCNY = price;
    priceUSD = await convertCNYtoUSD(priceCNY);
  }

  return `
🏆 [Spreadsheet](${SPREADSHEET_LINK})
⭐️ [More Products](${MORE_PRODUCTS_LINK})
🔗 [${productName}](${links.cnfans})
🔗 [${productName}](${links.kakobuy})
💶 Price: ¥${priceCNY} → $${priceUSD}
🎥 [TikTok](${TIKTOK_LINK})
📝 Free Shipping & $500 Coupon on First Order!
👉 [Kakobuy Register](https://ikako.vip/r/${KAKOBUY_AFFCODE})
👉 [CNFans Register](https://cnfans.com/register?ref=${CNFANS_REF})
`;
}

// --- Launch ---
bot.launch()
  .then(() => console.log("✅ Bot running on hosting environment..."))
  .catch((err) => console.error("❌ Bot launch failed:", err.message));

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
