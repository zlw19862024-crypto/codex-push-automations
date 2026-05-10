#!/usr/bin/env node

const fs = require("fs");
const https = require("https");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = process.cwd();
const CONFIG_PATH = path.join(ROOT, "config.env");
const MEMORY_PATH = path.join(ROOT, "douyin-cloud-memory.md");
const TOPIC_HISTORY_PATH = path.join(ROOT, ".douyin-topic-history.json");
const RUN_STATE_PATH = process.env.DOUYIN_RUN_STATE_PATH || path.join(ROOT, ".douyin-run-state.json");
const HOT_URL = "https://allhot.top/node/8";
const TARGET_HOUR = 10;

function redactUrl(value) {
  return String(value).replace(/key=[^&\s)]+/g, "key=<redacted>");
}

function readConfig() {
  const config = {
    PUSHPLUS_TOKEN: process.env.PUSHPLUS_TOKEN || "",
    WECHAT_WORK_WEBHOOK: "",
  };
  if (fs.existsSync(CONFIG_PATH)) {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const index = trimmed.indexOf("=");
      if (index === -1) continue;
      const key = trimmed.slice(0, index);
      if (key === "PUSHPLUS_TOKEN") config[key] = trimmed.slice(index + 1);
    }
  }
  return config;
}

function request(url, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const headers = {
      "User-Agent": "Mozilla/5.0 DouyinCreatorDailyMonitor/1.0",
      ...(options.headers || {}),
    };
    const req = https.request(url, { ...options, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        resolve({ statusCode: res.statusCode, body: data });
      });
    });
    req.setTimeout(45000, () => {
      req.destroy(new Error(`Request timed out: ${redactUrl(url)}`));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function postJson(url, payload) {
  const body = JSON.stringify(payload);
  try {
    const response = await request(
      url,
      { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } },
      body
    );
    return JSON.parse(response.body);
  } catch (_) {
    const raw = execFileSync(
      "curl",
      ["-L", "--max-time", "45", "-s", "-H", "Content-Type: application/json", "-d", body, url],
      { encoding: "utf8", maxBuffer: 1024 * 1024 }
    );
    return JSON.parse(raw);
  }
}

async function fetchText(url) {
  try {
    const response = await request(url);
    if (response.statusCode >= 200 && response.statusCode < 300 && response.body.trim()) {
      return { source: "node:https", body: response.body };
    }
  } catch (_) {
    // Fall back to curl below. Some hot-list pages are slow behind CDN from Node.
  }

  const body = execFileSync("curl", ["-L", "--max-time", "45", "-s", url], {
    encoding: "utf8",
    maxBuffer: 5 * 1024 * 1024,
  });
  return { source: "curl", body };
}

function nowShanghai() {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date()).replace(/\//g, "-");
}

function shanghaiDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
  };
}

function currentShanghaiDateParts() {
  const override = process.env.FORCE_SHANGHAI_TIME;
  return shanghaiDateParts(override ? new Date(override) : new Date());
}

function readRunState() {
  try {
    return JSON.parse(fs.readFileSync(RUN_STATE_PATH, "utf8"));
  } catch (_) {
    return { slots: [] };
  }
}

function writeRunState(state) {
  state.slots = (state.slots || []).slice(-80);
  fs.writeFileSync(RUN_STATE_PATH, JSON.stringify(state, null, 2));
}

function shouldRunNow() {
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (!["schedule", "workflow_dispatch"].includes(eventName)) return { ok: true, slot: null };
  const now = currentShanghaiDateParts();
  if (Number(now.hour) < TARGET_HOUR) {
    if (eventName === "workflow_dispatch") {
      console.log(`Run: manual dispatch before target hour.`);
      return { ok: true, slot: null };
    }
    console.log(`Skip: ${now.year}-${now.month}-${now.day} ${now.hour}:xx CST is before target hour.`);
    return { ok: false, slot: null };
  }
  const slot = `${now.year}-${now.month}-${now.day}-${String(TARGET_HOUR).padStart(2, "0")}`;
  if (eventName === "workflow_dispatch") {
    console.log(`Run: manual dispatch covering due slot ${slot}.`);
    return { ok: true, slot };
  }
  const state = readRunState();
  if ((state.slots || []).includes(slot)) {
    console.log(`Skip: slot ${slot} already pushed.`);
    return { ok: false, slot: null };
  }
  console.log(`Run: covering pending slot ${slot}.`);
  return { ok: true, slot };
}

function extractHotItems(html) {
  const items = [];
  const regex = /"position":\s*(\d+)\s*,\s*"name":\s*"([^"]+)"/g;
  let match;
  while ((match = regex.exec(html)) && items.length < 20) {
    items.push({ position: Number(match[1]), name: match[2] });
  }
  return items;
}

function fallbackHotItems() {
  return [
    { position: 1, name: "五一返程状态复盘" },
    { position: 2, name: "五四青年节年轻状态感" },
    { position: 3, name: "30秒状态自查挑战" },
    { position: 4, name: "母亲节状态管理预热" },
    { position: 5, name: "520约会前妆前服帖" },
    { position: 6, name: "618护肤理性囤货" },
  ];
}

function chooseHooks(items) {
  const names = items.map((item) => item.name);
  const travel = names.find((name) => /旅行|返程|假期|文旅|出游|铁路/.test(name));
  const youth = names.find((name) => /五四|青年|年轻/.test(name));
  const quick = names.find((name) => /30秒|打卡|挑战|复活赛|显眼包|状态/.test(name));
  const entertainment = names.find((name) => /明星|红毯|妆造|演唱会|做客|网红|达人|同款|上镜/.test(name));

  return {
    travel: travel || "五一旅行/返程场景",
    youth: youth || "年轻状态感",
    quick: quick || "30秒状态自查",
    entertainment: entertainment || "上镜状态话题",
  };
}

function futurePreview() {
  return [
    "**5月10日 母亲节**：妈妈状态管理、眼周/法令纹、疲惫感。",
    "**5月20日 520**：约会前妆前服帖、暗沉急救、上镜状态。",
    "**5月15日-6月18日 618**：30+抗初老不要盲囤，理性购买避坑。",
  ];
}

function scriptCard(index, title, hook, why, mistake, judgments, shots, sequence, comment, note) {
  return `---

## 脚本 ${index}｜${title}

**适合拍给谁：**
30-40 岁抗初老女性，${why.target}

**前三秒：**
“${hook}”

**为什么能留住：**
${why.reason}

**核心误区：**
${mistake}

**怎么判断：**
${judgments.map((item, i) => `${i + 1}. ${item}`).join("\n")}

**建议镜头：**
${shots.map((item) => `- ${item}`).join("\n")}

**完整口播顺序：**
${sequence.map((item, i) => `${i + 1}. ${item}`).join("\n")}

**评论互动：**
${comment}

**注意：**
${note}`;
}

function readTopicHistory() {
  const history = [];
  if (fs.existsSync(TOPIC_HISTORY_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(TOPIC_HISTORY_PATH, "utf8"));
      if (Array.isArray(parsed)) history.push(...parsed);
    } catch (_) {
      // Ignore corrupted history and rebuild from memory snippets.
    }
  }

  if (fs.existsSync(MEMORY_PATH)) {
    const raw = fs.readFileSync(MEMORY_PATH, "utf8");
    for (const match of raw.matchAll(/- Topics: (.+)/g)) {
      for (const title of match[1].split("；").map((item) => item.trim()).filter(Boolean)) {
        history.push({ title, ts: "memory" });
      }
    }
    for (const match of raw.matchAll(/生成 \d+ 条脚本[:：]([^。\n]+)/g)) {
      for (const title of match[1].split(/[；;、]/).map((item) => item.trim()).filter(Boolean)) {
        history.push({ title, ts: "memory" });
      }
    }
  }
  return history;
}

function normalizeTopic(title) {
  return title
    .replace(/[0-9０-９]+/g, "")
    .replace(/[+＋]/g, "")
    .replace(/[｜|：:？?，,。.\s]/g, "")
    .replace(/自查|快速|今天|今日|脚本|短视频|指南/g, "");
}

function isRecentlyUsed(candidate, recentTitles) {
  const normalized = normalizeTopic(candidate.title);
  return recentTitles.some((title) => {
    const old = normalizeTopic(title);
    return old && normalized && (old.includes(normalized) || normalized.includes(old));
  });
}

function saveTopicHistory(titles) {
  const previous = readTopicHistory();
  const now = nowShanghai();
  const next = [
    ...previous,
    ...titles.map((title) => ({ title, ts: now })),
  ].slice(-80);
  fs.writeFileSync(TOPIC_HISTORY_PATH, JSON.stringify(next, null, 2));
}

function createTopicCandidates(hooks) {
  return [
    {
      title: "母亲节前送礼别只看贵不贵",
      hook: "母亲节给妈妈买护肤品，先别问贵不贵，先看她到底是干、暗，还是眼周累。",
      target: "准备给妈妈或自己买抗初老护肤品，但怕花钱买错的人。",
      reason: "母亲节是确定性节点，用户有真实购买动作，内容能帮她降低试错成本。",
      mistake: "送护肤品最容易只看套盒、价格和包装，却忽略妈妈真实肤况。",
      judgments: ["眼周干纹明显：先看滋润度和使用感。", "脸色暗黄：再看抗氧化和防晒习惯。", "容易泛红刺痛：先避开高刺激猛功效。"],
      shots: ["场景：母亲节礼盒、便签写“先看肤况”。", "自查：妈妈常说的干、暗、红三类困扰。", "实验：手背厚重霜 vs 清爽乳液延展对比。", "权威：包装备案/成分表近景。", "风险：不要承诺淡纹、逆龄、治疗敏感。"],
      sequence: ["买之前先问三个问题：干不干、暗不暗、刺不刺。", "干的人先看保湿修护，不是先冲猛抗老。", "暗的人要把白天防晒和晚上抗氧化一起看。", "敏感不稳定的人，先做减法。", "送对需求，比送贵更重要。"],
      comment: "你给妈妈买护肤品最怕踩哪种坑？",
      note: "不把母亲节写成焦虑营销，不制造年龄压力。",
    },
    {
      title: "立夏后脸出油但还干怎么拍",
      hook: "立夏后最麻烦的不是油，是脸上出油、眼下却干，底妆一到下午就显老。",
      target: "换季后 T 区出油、两颊或眼下发干的 30+ 女性。",
      reason: "季节变化带来真实体感，用户能立刻对号入座。",
      mistake: "一出油就全脸控油，容易让眼下和两颊更干，纹路更明显。",
      judgments: ["T 区亮但两颊紧：分区护理。", "眼下卡粉：妆前别只控油。", "下午暗沉：看防晒、出油和氧化。"],
      shots: ["场景：温度计、纸巾按压 T 区。", "自查：额头、鼻翼、眼下分区看。", "实验：同一粉底在保湿区和控油区的区别。", "权威：防晒 SPF/PA 标识。", "风险：便签写“不要全脸一刀切”。"],
      sequence: ["立夏后护肤先分区。", "T 区可以轻控油，眼下和两颊要保湿修护。", "白天防晒别因为油就省掉。", "妆前薄、分区、少叠加，下午更不容易显脏。", "30+要的是稳定，不是全脸越干越好。"],
      comment: "你夏天是 T 区油，还是全脸都油？",
      note: "不说控油能治疗皮肤问题，只讲日常护理判断。",
    },
    {
      title: "520约会前别临时猛换护肤品",
      hook: "520前最不建议做的一件事：前一晚突然换一套猛功效护肤品。",
      target: "约会、拍照、见人前想让皮肤状态更稳的人。",
      reason: "520有明确场景，用户最关心的是少翻车、少卡粉、少泛红。",
      mistake: "把临时变美理解成临时猛叠功效，结果第二天泛红或搓泥。",
      judgments: ["第二天要上妆：前一晚少试新东西。", "皮肤本来不稳：先保湿修护。", "想提亮：不要忽略防晒和作息。"],
      shots: ["场景：日历圈出 520、化妆台。", "自查：脸颊泛红、鼻翼卡粉、眼下干纹。", "实验：厚涂多层护肤 vs 简化护肤后上妆。", "权威：成分表中酸/A醇等刺激风险提示。", "风险：屏幕写“重要场合前别冒险”。"],
      sequence: ["重要场合前，护肤目标不是猛，是稳。", "前一晚别试新酸、新A醇、新高浓度。", "早上妆前先看哪里干、哪里油。", "干区补水修护，油区少量轻薄。", "皮肤稳定，比临时追求奇迹更重要。"],
      comment: "你重要场合前最容易踩的护肤坑是什么？",
      note: "不承诺快速变白、快速淡纹。",
    },
    {
      title: "618囤护肤品前先做需求清单",
      hook: "618别先加购物车，先写一张脸的需求清单，不然很容易买一堆重复的。",
      target: "准备大促囤抗初老、防晒、修护产品的 30+ 女性。",
      reason: "大促前用户有强购买意图，内容从顾客利益出发，帮她省钱避坑。",
      mistake: "看到满减就囤同类产品，真正缺的步骤反而没补上。",
      judgments: ["已有防晒：先看是否适合夏天使用。", "已有精华：别重复买同功效。", "屏障不稳：先留预算给基础修护。"],
      shots: ["场景：购物车截图打码、纸上画预算表。", "自查：已有产品按防晒/修护/抗氧化分类。", "实验：把同类精华摆一排，标注重复功效。", "权威：备案、保质期、开封后期限标识。", "风险：便签写“先清库存再囤货”。"],
      sequence: ["大促前先清点，不是先下单。", "把手里产品分成防晒、修护、抗氧化、眼周。", "重复的先别买，缺口再补。", "30+抗初老不是越多越好，是搭配合理。", "少买错，就是省钱。"],
      comment: "你购物车里重复最多的是防晒、精华还是面霜？",
      note: "不写全网最低、错过后悔等强促销话术。",
    },
    {
      title: "端午出游前防晒别只看倍数",
      hook: "端午出游前买防晒，不是 SPF 越高越适合你，还要看场景和肤感。",
      target: "准备端午出游、户外拍照、怕晒黑也怕闷的人。",
      reason: "端午假期是可预测热点，能提前准备内容和货盘。",
      mistake: "只看 SPF 数字，不看补涂、肤感和是否适合上妆。",
      judgments: ["户外时间长：看防护和补涂。", "通勤为主：看肤感和稳定。", "要化妆：看是否搓泥、泛白。"],
      shots: ["场景：行李箱、防晒、遮阳伞。", "自查：手背涂防晒看泛白和成膜。", "实验：防晒后直接上粉底看搓泥。", "权威：SPF/PA 包装近景。", "风险：提醒防晒不等于不用物理遮挡。"],
      sequence: ["出游防晒先看场景。", "户外时间长，补涂比只看高倍数更重要。", "要拍照化妆，就看泛白和搓泥。", "敏感不稳的人，先小范围试用。", "适合自己的防晒，才更容易坚持用。"],
      comment: "你最怕防晒哪一点：闷、白、搓泥，还是拔干？",
      note: "防晒建议为日常科普，不替代医疗建议。",
    },
    {
      title: "熬夜后脸黄不是只靠美白",
      hook: "熬夜后脸黄，先别急着把美白精华叠三层，先看你是不是又干又暗。",
      target: "加班、追剧、睡眠不稳定后脸色显累的 30+ 女性。",
      reason: "熬夜是高频生活痛点，不依赖单一热点，适合长期垂直涨粉。",
      mistake: "把所有暗沉都归因于不够白，忽略保湿、氧化和作息影响。",
      judgments: ["脸紧又暗：先补水修护。", "出油后暗沉：看氧化和清洁。", "持续异常暗沉：不要用护肤替代就医。"],
      shots: ["场景：电脑、深夜时钟、第二天镜前。", "自查：自然光看脸颊光泽。", "实验：半边脸妆前保湿对比。", "权威：抗氧化成分表近景。", "风险：便签写“别把熬夜补救神化”。"],
      sequence: ["熬夜后的脸黄，不一定先美白。", "先看干不干，再看暗不暗。", "干的人先把保湿修护做稳。", "暗沉再考虑抗氧化和防晒。", "少熬夜比任何急救都重要。"],
      comment: "你熬夜后是脸黄、眼下垮，还是爆痘？",
      note: "避免承诺熬夜急救一夜恢复。",
    },
    {
      title: "空调房眼下干纹怎么自救",
      hook: "夏天在空调房待一天，最先出卖年龄感的，往往不是法令纹，是眼下干纹。",
      target: "办公室、直播间、空调房久坐后眼下卡粉的人。",
      reason: "贴合工作场景，顾客痛点具体，可拍摄性强。",
      mistake: "眼下干就狂叠厚重眼霜，反而搓泥、长脂肪粒感。",
      judgments: ["眼下细纹只在上妆后明显：先看妆前保湿。", "全天紧绷：看环境和修护。", "刺痛泛红：先减少刺激。"],
      shots: ["场景：空调出风口、办公桌、粉扑。", "自查：眼下近景但不过度磨皮。", "实验：眼下少量保湿后再上遮瑕。", "权威：成分表甘油/泛醇/神经酰胺。", "风险：提醒不要把眼周问题夸大成衰老恐吓。"],
      sequence: ["空调房眼下干，先别急着怪年龄。", "先看是不是缺水、底妆厚、遮瑕太干。", "妆前眼下少量保湿，等吸收再上妆。", "白天不要频繁厚叠。", "眼下舒服，整张脸会更显精神。"],
      comment: "你眼下卡粉一般出现在上午还是下午？",
      note: "不承诺消除眼纹，只讲干纹和妆前状态。",
    },
    {
      title: "直播高清镜头下毛孔显脏怎么办",
      hook: "高清镜头下毛孔显脏，不一定是毛孔突然变大，可能是底妆和出油让纹理更明显。",
      target: "经常直播、拍短视频、自拍视频时觉得皮肤纹理明显的人。",
      reason: "直接服务直播带货人群和短视频拍摄场景。",
      mistake: "为了遮毛孔把底妆越涂越厚，镜头下反而更显脏。",
      judgments: ["近看粉堆在毛孔：底妆太厚。", "下午油光明显：妆前控油和定妆不足。", "脸颊泛红粗糙：先看屏障状态。"],
      shots: ["场景：补光灯、手机前置镜头。", "自查：自然光和补光灯下各看一次。", "实验：厚粉底 vs 薄涂分区。", "权威：非粉底产品夸大遮瑕风险提示。", "风险：不制造毛孔焦虑。"],
      sequence: ["镜头下毛孔明显，先别急着厚盖。", "越厚越容易卡在纹理里。", "妆前分区，出油区轻控油，干区别拔干。", "底妆少量多次，比一次糊厚更自然。", "镜头里干净，比无瑕更真实。"],
      comment: "你拍视频最怕毛孔、暗沉还是卡粉？",
      note: "不说缩小毛孔、永久改善。",
    },
    {
      title: "敏感期别跟风刷酸和猛A",
      hook: "皮肤一泛红就想猛药修好，这一步很容易让状态更乱。",
      target: "换季、熬夜、压力后皮肤不稳定但想抗初老的人。",
      reason: "能建立专业信任，适合低营销科普定位。",
      mistake: "把抗初老等同于刷酸、A 醇、高浓度猛叠。",
      judgments: ["刺痛泛红：先停刺激。", "脱皮紧绷：先修护保湿。", "稳定后再考虑功效节奏。"],
      shots: ["场景：桌上摆很多功效精华，打叉。", "自查：脸颊泛红区域示意。", "实验：便签列出停用清单。", "权威：产品注意事项、浓度提示。", "风险：严重不适建议咨询专业医生。"],
      sequence: ["敏感期抗初老，第一步不是猛。", "先把刺激降下来。", "清洁温和，保湿修护，白天防晒。", "等状态稳定，再谈功效节奏。", "抗初老要长期，不是靠一晚硬扛。"],
      comment: "你皮肤不稳定时最容易叠什么产品？",
      note: "不做治疗承诺，不指导医疗处理。",
    },
    {
      title: "法令纹显重可能是表情和卡粉叠加",
      hook: "法令纹突然显重，先别急着焦虑，有时候是干、卡粉和表情纹叠在一起。",
      target: "拍照或上妆后觉得法令纹更明显的 30+ 女性。",
      reason: "精准击中抗初老人群高频焦虑，但表达低营销。",
      mistake: "把所有法令纹都归因于不可逆衰老，忽略妆前和表情影响。",
      judgments: ["素颜不明显，上妆明显：先看卡粉。", "下午更明显：看干燥和底妆堆积。", "长期结构变化：护肤不要夸大作用。"],
      shots: ["场景：微笑前后对比但不羞辱。", "自查：素颜和上妆后同角度。", "实验：法令纹处少粉 vs 厚粉。", "权威：皮肤纹理和底妆科普资料镜头。", "风险：不承诺填平法令纹。"],
      sequence: ["法令纹显重，先分清是纹，还是卡粉。", "素颜不明显、上妆明显，多半先调整底妆。", "法令纹位置少量上粉，别反复盖。", "日常保湿、防晒、稳定状态。", "减少焦虑，比盲目下单更重要。"],
      comment: "你的法令纹是素颜明显，还是上妆后明显？",
      note: "不说淡化、填平、逆龄。",
    },
    {
      title: "女明星上镜感别只学同款色号",
      hook: `看到“${hooks.entertainment}”的妆造，别只抄同款色号，30+更该学她的底妆干净感。`,
      target: "被明星/达人妆造吸引，但更需要日常上镜状态的人。",
      reason: "娱乐热点可借势，但落点仍是妆前、底妆、状态管理。",
      mistake: "只买同款口红或粉底色号，却忽略自己的肤况和光线。",
      judgments: ["上镜暗沉：先看底妆薄厚和光线。", "眼下累：看遮瑕和保湿。", "脸颊脏：看粉量和出油。"],
      shots: ["场景：明星热搜标题打码、手机刷到妆造。", "自查：自拍镜头下看眼下和两颊。", "实验：同一光线下厚底妆 vs 薄底妆。", "权威：镜头光线、底妆反光示意。", "风险：不蹭负面八卦，只学妆造逻辑。"],
      sequence: ["明星上镜好看，不是只靠同款色号。", "普通人更该学底妆干净、眼下不垮、脸颊有光。", "30+底妆越厚，越容易显纹理。", "妆前把干、暗、油分清楚。", "学方法，比买同款更有用。"],
      comment: "你刷到明星妆造时，最想学的是底妆、眼妆还是口红？",
      note: "不使用明星肖像做商业暗示，不硬蹭争议话题。",
    },
    {
      title: "早八通勤脸别靠厚粉底硬撑",
      hook: "早上赶时间脸很垮，最容易做错的是用厚粉底硬盖。",
      target: "通勤、接送孩子、早起上班后脸显累的人。",
      reason: "日常高频场景，适合做连续账号内容，不依赖节日热点。",
      mistake: "把显累直接用粉底遮掉，忽略眼下、暗沉和干燥。",
      judgments: ["眼下青：先看遮瑕位置。", "脸暗：看防晒和轻薄底妆。", "卡纹：妆前保湿不足或粉太厚。"],
      shots: ["场景：闹钟、通勤包、地铁入口。", "自查：出门前自然光看眼下。", "实验：厚粉底全脸盖 vs 重点少量修饰。", "权威：产品用量示意，不夸大功效。", "风险：不制造通勤女性焦虑。"],
      sequence: ["早八脸显累，不要先厚盖。", "先处理眼下，再薄修肤色。", "干的地方先保湿，油的地方少量定妆。", "底妆轻，下午才不容易脏。", "省时间，也省补妆麻烦。"],
      comment: "你早上最赶的是护肤、防晒还是底妆？",
      note: "不把疲惫感包装成年龄羞辱。",
    },
  ];
}

function pickDailyTopics(items) {
  const hooks = chooseHooks(items);
  const history = readTopicHistory();
  const recentTitles = history.slice(-42).map((item) => item.title);
  const candidates = createTopicCandidates(hooks);
  const fresh = candidates.filter((candidate) => !isRecentlyUsed(candidate, recentTitles));
  const selected = (fresh.length >= 3 ? fresh : candidates).slice(0, 3);
  return { hooks, selected };
}

function buildDailyContent(items) {
  const { hooks, selected } = pickDailyTopics(items);
  const hotSummary = items.slice(0, 6).map((item) => `${item.position}. ${item.name}`).join("；");
  const date = nowShanghai();
  const titles = selected.map((topic) => topic.title);
  const scripts = selected
    .map((topic, index) =>
      scriptCard(
        index + 1,
        topic.title,
        topic.hook,
        { target: topic.target, reason: topic.reason },
        topic.mistake,
        topic.judgments,
        topic.shots,
        topic.sequence,
        topic.comment,
        topic.note
      )
    )
    .join("\n\n");

  const fullArticle = `# 今日 30+抗初老短视频选题

**一句话摘要：**
今天不重复旧主题，优先拍“${titles.join(" / ")}”，每个主题只推一次，后续换新切口。

**实时热点参考：**
${hotSummary}

## 未来热点预告

${futurePreview().map((item) => `- ${item}`).join("\n")}

## 本期脚本

${titles.map((title, index) => `${index + 1}. ${title}`).join("\n")}

${scripts}

---

**生成时间：** ${date} Asia/Shanghai`;

  const wechatSummary = `# 今日30+抗初老选题

一句话：今天已避开最近重复主题，换成新的顾客利益切口。

未来热点：母亲节、520、618。

## 脚本目录
${selected.map((topic, index) => `${index + 1}. ${topic.title}\n前三秒：${topic.hook}`).join("\n\n")}

热点参考：${hooks.travel} / ${hooks.youth} / ${hooks.quick} / ${hooks.entertainment}

完整版已推送到个人微信。`;

  return { fullArticle, wechatSummary, titles };
}

async function pushWechat(webhook, content) {
  if (!webhook) return { skipped: true };
  return postJson(webhook, { msgtype: "markdown", markdown: { content } });
}

async function pushPlus(token, title, content) {
  if (!token) return { skipped: true };
  return postJson("https://www.pushplus.plus/send", { token, title, content, template: "markdown" });
}

async function main() {
  const config = readConfig();
  if (!config.PUSHPLUS_TOKEN && process.env.DRY_RUN !== "1") {
    throw new Error("Missing PUSHPLUS_TOKEN");
  }
  const runGate = shouldRunNow();
  if (!runGate.ok) return;
  let source = HOT_URL;
  let items = [];
  try {
    const fetched = await fetchText(HOT_URL);
    source = `${HOT_URL} via ${fetched.source}`;
    items = extractHotItems(fetched.body);
  } catch (error) {
    source = `${HOT_URL} failed: ${error.message}`;
  }
  if (!items.length) {
    items = fallbackHotItems();
    source = `${source}; fallback calendar hooks`;
  }
  const { fullArticle, wechatSummary, titles } = buildDailyContent(items);
  const dryRun = process.env.DRY_RUN === "1";

  const wechatResult = { skipped: true, reason: "disabled" };
  const pushPlusResult = dryRun
    ? { skipped: true, reason: "DRY_RUN" }
    : await pushPlus(config.PUSHPLUS_TOKEN, "今日30+抗初老短视频选题", fullArticle);

  if (!dryRun) {
    saveTopicHistory(titles);
    if (runGate.slot) {
      const runState = readRunState();
      runState.slots = runState.slots || [];
      if (!runState.slots.includes(runGate.slot)) {
        runState.slots.push(runGate.slot);
      }
      writeRunState(runState);
    }
  }

  const memoryEntry = `

## Local scheduled run ${nowShanghai()} CST${dryRun ? " DRY_RUN" : ""}

- Source: ${source}。
- Hot items: ${items.slice(0, 6).map((item) => item.name).join("；")}
- Topics: ${titles.join("；")}
- Output: 卡片式 30+抗初老低营销科普脚本 ${titles.length} 条，已避开近期重复主题。
- WeChat Work: ${JSON.stringify(wechatResult)}
- PushPlus: ${JSON.stringify(pushPlusResult)}
`;
  if (!dryRun) {
    fs.appendFileSync(MEMORY_PATH, memoryEntry);
  }

  console.log(JSON.stringify({ ok: true, dryRun, titles, wechatResult, pushPlusResult }, null, 2));
}

main().catch((error) => {
  const message = `

## Local scheduled run failed ${nowShanghai()} CST

- Error: ${error.stack || error.message}
`;
  try {
    fs.appendFileSync(MEMORY_PATH, message);
  } catch (_) {
    // Ignore logging failure.
  }
  console.error(error);
  process.exit(1);
});
