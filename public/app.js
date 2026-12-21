const STAGES = ["intake", "feasibility", "build", "ceo-external", "operate"];
const STAGE_LABEL = {
  intake: "登记",
  feasibility: "可行性",
  build: "开发准备",
  "ceo-external": "对外决定",
  operate: "运营",
  stopped: "已停止",
};
const DECISIONS = {
  D1: { title: "D1 是否开发", outcomes: ["做", "不做", "改方向", "只验证先不开发"] },
  D2: { title: "D2 是否公开上线", outcomes: ["批准", "不批准"] },
  D3: { title: "D3 是否花钱投放", outcomes: ["批准", "不批准"], limit: "批准预算上限" },
  D4: { title: "D4 是否对外报价收款", outcomes: ["批准", "不批准"], limit: "价格或折扣边界" },
  D5: { title: "D5 继续 / 转向 / 停止", outcomes: ["继续", "转向", "停止"] },
  D6: { title: "D6 是否在推特发帖", outcomes: ["批准", "不批准"] },
  D7: { title: "D7 是否在 Reddit 发帖", outcomes: ["批准", "不批准"] },
};

const ACTOR_TITLES = new Map(
  Object.entries({
    product: "产品经理",
    engineering: "研发",
    qa: "测试",
    growth: "增长",
    sales: "销售",
    ops: "运维",
    marketing: "市场营销",
    research: "竞品调研",
    monitor: "竞品长期监控",
    "ceo-telegram": "CEO（群消息）",
    "ceo-console": "CEO（控制台）",
  }),
);
const ACTIONS = {
  public_deploy: "在 Cloudflare 公开部署",
  ad_spend: "花钱投放",
  external_quote: "对外报价和收款",
};
const ROLE_LABEL = {
  main: "Main",
  planner: "Planner",
  ceo: "CEO",
  system: "系统",
};

function roleLabel(id, harness) {
  if (ROLE_LABEL[id]) return ROLE_LABEL[id];
  const w = harness?.workers?.find((x) => x.id === id);
  return w?.title || id;
}

const TOOL_LABEL = {
  llm: "Workers AI / DeepSeek",
  github: "GitHub",
  cursor: "Cursor",
  "record-test": "登记测试结论",
  "record-deploy": "登记内部预览",
  "public-deploy": "公开部署",
  "ad-spend": "投放接口",
  "external-quote": "报价与收款",
};

const STATUS_LABEL = { idle: "待命", working: "进行中", waiting: "等待", blocked: "门禁拦住" };

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
};

let token = sessionStorage.getItem("ceoToken") || "";
let current = null;
let selectedDoc = null;
let pollTimer = null;
let actionMsg = "";
let chatDraft = "";
let openPlanner = new Set();
let openInvocation = new Set();

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) showLogin("令牌不正确");
  if (!res.ok) throw new Error(body.error || `请求失败：${res.status}`);
  return body;
}

function fmtTime(iso) {
  return new Date(iso).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + "（北京时间）";
}

/** 只做安全子集的 Markdown 渲染：所有文本先转义，再按行套结构。 */
function renderMarkdown(md) {
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const inline = (s) =>
    esc(s)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const out = [];
  let list = null;
  let table = null;
  const flush = () => {
    if (list) out.push(`<${list.tag}>${list.items.join("")}</${list.tag}>`), (list = null);
    if (table) out.push(`<table>${table.join("")}</table>`), (table = null);
  };
  for (const line of md.split("\n")) {
    let m;
    if (line.startsWith("|")) {
      if (/^\|\s*-{3}/.test(line)) continue;
      if (list) flush();
      table ??= [];
      table.push(`<tr>${line.split("|").slice(1, -1).map((c) => `<td>${inline(c.trim())}</td>`).join("")}</tr>`);
      continue;
    }
    if ((m = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/))) {
      const tag = /^\s*\d+\./.test(line) ? "ol" : "ul";
      if (table || (list && list.tag !== tag)) flush();
      list ??= { tag, items: [] };
      list.items.push(`<li>${inline(m[1].replace(/^\[( |x)\]\s*/i, (_, x) => (x.trim() ? "☑ " : "☐ ")))}</li>`);
      continue;
    }
    flush();
    if ((m = line.match(/^(#{1,4})\s+(.*)$/))) out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
    else if ((m = line.match(/^>\s?(.*)$/))) out.push(`<blockquote>${inline(m[1])}</blockquote>`);
    else if (/^-{3,}$/.test(line.trim())) out.push("<hr />");
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return out.join("\n");
}

function showLogin(msg = "") {
  $("#login").classList.remove("hidden");
  $("#app").classList.add("hidden");
  $("#logout").classList.add("hidden");
  $("#login-error").textContent = msg;
}

async function showApp() {
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#logout").classList.remove("hidden");
  await loadProjects();
  const slug = location.hash.slice(1);
  if (slug) await openProject(slug);
}

async function loadHealth() {
  const h = await fetch("/api/health").then((r) => r.json()).catch(() => null);
  const box = $("#health");
  box.replaceChildren();
  if (!h) return;
  box.append(
    el("span", {}, h.llm === "workers-ai" ? `模型：Workers AI` : "模型：模板模式（离线）"),
    el("span", {}, h.deepseekConfigured ? "备用：DeepSeek" : "备用：未配置"),
    el("span", {}, h.cursorConfigured ? "研发：Cursor" : "研发：未配置 Cursor"),
    el("span", {}, h.notion ? "Notion：同步中" : "Notion：未配置"),
    el("span", {}, h.cloudflareDeployConfigured ? "公开部署：已配置" : "公开部署：缺 Cloudflare 凭据"),
    el("span", {}, h.adsConfigured ? "投放：已配置" : "投放：缺广告账户"),
    el("span", {}, h.quoteConfigured ? "报价收款：已配置" : "报价收款：缺通道"),
    el("span", {}, h.telegramConfigured ? "Telegram：已配置" : "Telegram：缺机器人令牌"),
    ...(h.socialChannels || []).map((c) => el("span", {}, `${c.name}：${c.configured ? "已配置" : "缺凭据"}`)),
  );
}

async function loadProjects() {
  const list = await api("/projects");
  const ul = $("#projects");
  ul.replaceChildren();
  if (!list.length) ul.append(el("li", { class: "muted" }, "暂无项目"));
  for (const p of list) {
    ul.append(
      el(
        "li",
        { class: current?.project.slug === p.slug ? "active" : "", onclick: () => openProject(p.slug) },
        el("span", {}, p.name),
        el("span", { class: `badge stage-${p.stage}` }, STAGE_LABEL[p.stage] || p.stage),
      ),
    );
  }
}

async function openProject(slug) {
  if (current?.project.slug !== slug) (selectedDoc = null), (actionMsg = ""), (chatDraft = ""), (openPlanner = new Set()), (openInvocation = new Set());
  location.hash = slug;
  current = await api(`/projects/${slug}`);
  renderDetail();
  await loadProjects();
  clearTimeout(pollTimer);
  if (current.project.job === "running") pollTimer = setTimeout(() => openProject(slug), 2500);
  else if (["creating-repo", "coding", "committed"].includes(current.engineering.status)) pollTimer = setTimeout(() => openProject(slug), 30000);
  else if (current.executions?.public_deploy?.status === "running") pollTimer = setTimeout(() => openProject(slug), 5000);
}

function renderDetail() {
  const { project, handoffs, pending, externalActions, audit, workspace, harness, ceoReport } = current;
  const root = $("#detail");
  const frag = $("#detail-tpl").content.cloneNode(true);
  const f = (name) => frag.querySelector(`[data-f="${name}"]`);

  f("name").textContent = project.name;
  f("slug").textContent = project.slug;
  f("idea").textContent = `CEO 想法原文：${project.idea}`;

  const stages = f("stages");
  const idx = STAGES.indexOf(project.stage);
  for (const [i, s] of STAGES.entries()) {
    const cls = project.stage === "stopped" ? "" : i < idx ? "done" : i === idx ? "current" : "";
    stages.append(el("li", { class: cls }, `${STAGE_LABEL[s]} · ${s}`));
  }
  if (project.stage === "stopped") stages.append(el("li", { class: "stopped" }, "已停止 · stopped"));

  const job = f("job");
  if (project.job === "running") {
    job.textContent = `岗位工作中：${project.jobLabel || ""}（自动刷新）`;
    job.className = "job running";
  } else if (project.job === "error") {
    job.textContent = `上次派工失败：${project.lastError}`;
    job.className = "job error";
  } else {
    job.textContent = pending.length
      ? `等待 CEO 决定：${pending.map((p) => current.decisionCatalog?.[p]?.title ?? DECISIONS[p]?.title ?? p).join("、")}`
      : "";
  }
  f("ceo-report").textContent = ceoReport?.summary || "";
  renderChat(f, project, current.messages || []);
  renderPlanner(f, current.plannerReasoning, current.plannerHistory || [], current.intents || []);
  renderInvocations(f, current.invocations || []);
  renderHarness(f, harness);

  renderDecisionForm(f, project, pending, current.decisionCatalog);
  renderSocialChannels(f, current);
  renderActions(f, externalActions, current.executions, current.socialChannels);
  renderRegen(f, project);
  renderEngineering(f, project, current.engineering);
  renderDocs(f, handoffs, workspace);

  const auditList = f("audit");
  for (const a of audit) {
    auditList.append(
      el("li", {}, el("time", {}, fmtTime(a.at)), `${roleLabel(a.actor, harness)}：${a.event}${a.detail ? ` — ${a.detail}` : ""}`),
    );
  }
  root.replaceChildren(frag);
  const chatLog = root.querySelector(".chat-log");
  if (chatLog) chatLog.scrollTop = chatLog.scrollHeight;
}

function renderSocialChannels(f, current) {
  const box = f("social-channels");
  if (!box) return;
  const channels = current.socialChannels || [];
  const social = current.social || { drafts: {}, approved: {} };
  box.replaceChildren();
  if (!channels.length) {
    box.append(el("p", { class: "muted" }, "还没有注册任何社媒发帖渠道。"));
    return;
  }
  for (const ch of channels) {
    const draft = social.drafts?.[ch.id];
    const approved = Boolean(social.approved?.[ch.id]);
    const card = el("div", { class: `agent ${ch.enabled ? "working" : ""}` });
    const head = el("strong", {}, `${ch.name}（${ch.decisionId}）`);
    const toggle = el(
      "button",
      { type: "button", class: "secondary", onclick: async () => {
        try {
          const next = ch.enabled
            ? (channels.filter((c) => c.enabled && c.id !== ch.id).map((c) => c.id))
            : [...channels.filter((c) => c.enabled).map((c) => c.id), ch.id];
          await api(`/projects/${current.project.slug}/channels`, { method: "POST", body: JSON.stringify({ channels: next }) });
          await openProject(current.project.slug);
        } catch (err) {
          alert(`调整渠道失败：${err.message}`);
        }
      } },
      ch.enabled ? "关闭渠道" : "开启渠道",
    );
    card.append(
      el("div", { class: "title-row" }, head, toggle),
      el("p", { class: "muted" }, `${ch.enabled ? "已开启" : "已关闭"}｜${ch.configured ? "凭据已配置" : "凭据未配置（批准后发帖会明确失败）"}`),
    );
    if (ch.enabled && ch.draftReady && draft) {
      card.append(el("p", { class: "muted" }, approved ? "CEO 已批准，发帖使用批准时的内容。" : "草稿，未批准不得发布。"));
      if (draft.text) card.append(el("p", {}, draft.text));
      if (draft.title) card.append(el("h3", {}, draft.title), el("p", { class: "muted" }, `目标版面：r/${draft.subreddit}`), el("p", { class: "muted" }, draft.body));
      card.append(el("p", { class: "muted" }, `生成方式：${draft.model ? `${draft.source}（${draft.model}）` : draft.source}`));
    } else if (ch.enabled) {
      card.append(el("p", { class: "muted" }, "测试通过后会生成本渠道的待批准草稿。"));
    }
    box.append(card);
  }
}

function renderDecisionForm(f, project, pending, catalog) {
  const card = f("pending-card");
  if (project.stage === "stopped") return card.remove();
  if (!pending.length) {
    card.classList.remove("gate");
    card.querySelector("h2").textContent = "CEO 决定";
  }
  const box = f("decision-cards");
  const errBox = f("decision-error");
  box.replaceChildren();
  if (!pending.length) {
    box.append(el("p", { class: "muted" }, "当前没有待批准事项。"));
    return;
  }
  for (const id of pending) {
    const title = catalog?.[id]?.title ?? DECISIONS[id]?.title ?? id;
    const button = el("button", { type: "button" }, "批准");
    button.addEventListener("click", async () => {
      if (!confirm(`确认批准「${title}」？`)) return;
      errBox.textContent = "";
      button.disabled = true;
      try {
        await api(`/projects/${project.slug}/decisions`, { method: "POST", body: JSON.stringify({ id, oneClick: true }) });
        actionMsg = "";
        await openProject(project.slug);
      } catch (err) {
        errBox.textContent = err.message;
        button.disabled = false;
      }
    });
    box.append(el("div", { class: "decision-card" }, el("strong", {}, title), button));
  }
}

function renderActions(f, checks, executions, socialChannels) {
  const box = f("actions");
  f("action-msg").textContent = actionMsg;
  const execBox = f("executions");
  execBox.replaceChildren();
  const entries = [
    ...Object.entries(ACTIONS),
    ...(socialChannels || []).map((c) => [c.actionKind, c.actionTitle]),
  ];
  for (const [kind, title] of entries) {
    const c = checks[kind];
    const ex = executions?.[kind];
    if (ex && ex.status !== "idle") {
      execBox.append(el("li", {}, `${title}：${ex.status} — ${ex.message}${ex.url ? `（${ex.url}）` : ""}`));
    }
    box.append(
      el(
        "div",
        { class: `action ${c.allowed ? "allowed" : ""}` },
        el("strong", {}, `${title}（${c.decision}）`),
        el("p", {}, c.reason),
        ex && ex.status !== "idle" ? el("p", {}, `执行结果：${ex.message}`) : el("p", {}, "尚未执行"),
        el(
          "button",
          {
            type: "button",
            class: "secondary",
            onclick: async () => {
              try {
                const r = await api(`/projects/${current.project.slug}/actions`, {
                  method: "POST",
                  body: JSON.stringify({ kind }),
                });
                actionMsg = r.message;
              } catch (err) {
                actionMsg = `执行失败：${err.message}`;
              }
              await openProject(current.project.slug);
            },
          },
          "执行",
        ),
      ),
    );
  }
}

function renderRegen(f, project) {
  const box = f("regen");
  const running = project.job === "running";
  const add = (label, stage) =>
    box.append(
      el(
        "button",
        {
          type: "button",
          class: "secondary",
          ...(running ? { disabled: "" } : {}),
          onclick: async () => {
            try {
              await api(`/projects/${project.slug}/regenerate`, { method: "POST", body: JSON.stringify({ stage }) });
              actionMsg = "";
            } catch (err) {
              actionMsg = `重做被拒绝：${err.message}`;
            }
            await openProject(project.slug);
          },
        },
        label,
      ),
    );
  if (project.stage === "feasibility") add("重做可行性阶段", "feasibility");
  if (["build", "ceo-external", "operate"].includes(project.stage)) add("重做 build 阶段草稿", "build");
}

function sourceLabel(h) {
  if (h.source === "template") return "模板占位";
  const who = h.source === "deepseek" ? "DeepSeek（备用）" : "Workers AI";
  return h.model ? `${who} · ${h.model}` : who;
}

const ENG_LABEL = {
  "not-started": "未开始（CEO 批准开发、需求和研发计划完成后自动启动）",
  "waiting-config": "等待配置",
  "creating-repo": "正在建立本项目独立仓库",
  coding: "Cursor 研发 agent 正在写代码（每 2 分钟同步一次）",
  committed: "PR 已开，等 CI 通过后由研发侧自动合并（每 2 分钟同步一次）",
  testing: "已合并，等测试岗按验收标准实测并登记结论",
  "test-passed": "测试通过，可以部署内部预览（公开上线仍须 CEO 批准 D2）",
  failed: "失败",
};

function safeLink(url) {
  return /^https:\/\//.test(url || "") ? el("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, url) : document.createTextNode(url || "");
}

function renderEngineering(f, project, eng) {
  const card = f("engineering-card");
  const approved = ["build", "ceo-external", "operate"].includes(project.stage);
  if (!approved && eng.status === "not-started") return card.remove();
  f("eng-status").textContent = `状态：${ENG_LABEL[eng.status] || eng.status}${eng.reason ? ` — ${eng.reason}` : ""}`;
  f("eng-status").className = `job ${eng.status === "failed" ? "error" : eng.status === "coding" ? "running" : ""}`;
  const facts = f("eng-facts");
  const fact = (label, value) => value && facts.append(el("li", {}, `${label}：`, safeLink(value)));
  fact("产品仓库", eng.repoUrl);
  fact("Cursor 研发 agent", eng.cursorAgentUrl);
  if (eng.runStatus) facts.append(el("li", {}, `Cursor 运行状态：${eng.runStatus}`));
  if (eng.branch) facts.append(el("li", {}, `分支：${eng.branch}`));
  fact("代码 PR", eng.prUrl);
  fact("已合并 PR", eng.mergedPrUrl);
  if (eng.mergedAt) facts.append(el("li", {}, `合并时间：${fmtTime(eng.mergedAt)}`));
  if (eng.fixRounds) facts.append(el("li", {}, `退回研发次数：${eng.fixRounds}`));
  if (eng.testNote) facts.append(el("li", {}, `测试记录：${eng.testNote}`));
  fact("内部预览（非公开上线）", eng.deployUrl);
  fact("公开上线", eng.publicUrl);
  if (eng.summary) facts.append(el("li", {}, `研发说明：${eng.summary}`));

  const errBox = f("eng-error");
  const send = async (body) => {
    errBox.textContent = "";
    try {
      await api(`/projects/${project.slug}/engineering`, { method: "POST", body: JSON.stringify(body) });
      await openProject(project.slug);
    } catch (err) {
      errBox.textContent = err.message;
    }
  };
  const startForm = f("eng-start");
  if (["creating-repo", "coding", "committed", "testing", "test-passed"].includes(eng.status) || project.stage === "stopped") startForm.remove();
  else startForm.addEventListener("submit", (e) => {
    e.preventDefault();
    send({ op: "start", ...Object.fromEntries(new FormData(startForm)) });
  });
  const testForm = f("eng-test");
  if (eng.status !== "testing" || project.stage === "stopped") testForm.remove();
  else testForm.addEventListener("submit", (e) => {
    e.preventDefault();
    send({ op: "record-test", ...Object.fromEntries(new FormData(testForm)) });
  });
  const productionForm = f("eng-production");
  if (eng.status !== "test-passed" || !eng.publicUrl || project.stage === "stopped") productionForm.remove();
  else productionForm.addEventListener("submit", (e) => {
    e.preventDefault();
    send({ op: "record-production", ...Object.fromEntries(new FormData(productionForm)) });
  });
  const deployForm = f("eng-deploy");
  if (eng.status !== "test-passed" || project.stage === "stopped") deployForm.remove();
  else deployForm.addEventListener("submit", (e) => {
    e.preventDefault();
    send({ op: "record-deploy", ...Object.fromEntries(new FormData(deployForm)) });
  });
  const refresh = f("eng-refresh");
  if (eng.status !== "coding" && eng.status !== "committed") refresh.remove();
  else refresh.addEventListener("click", () => send({ op: "refresh" }));
}

function renderChat(f, project, messages) {
  const log = f("chat-log");
  log.replaceChildren();
  if (!messages.length) log.append(el("p", { class: "muted" }, "还没有对话。可以直接问 Main 现在进展如何。"));
  for (const m of messages) {
    log.append(
      el(
        "div",
        { class: `bubble ${m.from}` },
        el("small", {}, `${m.from === "ceo" ? "CEO" : "Main"} · ${fmtTime(m.at)}`),
        m.text,
      ),
    );
  }
  const form = f("chat-form");
  const box = form.elements.text;
  box.value = chatDraft;
  box.addEventListener("input", () => {
    chatDraft = box.value;
  });
  const errBox = f("chat-error");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = box.value.trim();
    errBox.textContent = "";
    if (!text) return;
    try {
      await api(`/projects/${project.slug}/messages`, { method: "POST", body: JSON.stringify({ text }) });
      chatDraft = "";
      await openProject(project.slug);
    } catch (err) {
      errBox.textContent = err.message;
    }
  });
}

function decisionSourceLabel(reasoning) {
  if (reasoning.source === "deepseek") return `DeepSeek${reasoning.model ? `（${reasoning.model}）` : ""}`;
  if (reasoning.source === "workers-ai") return `Workers AI${reasoning.model ? `（${reasoning.model}）` : ""}`;
  if (reasoning.source === "rule-fallback") return "规则兜底";
  return "未记录通道";
}

function fillReason(dl, reasoning) {
  dl.replaceChildren();
  const row = (k, v) => {
    dl.append(el("dt", {}, k), el("dd", {}, v || "—"));
  };
  row("推理通道", decisionSourceLabel(reasoning));
  row("需求", reasoning.requirements);
  row("目标", reasoning.goals);
  row("当前进展", reasoning.progress);
  row("下一步", reasoning.nextWorkerTitle ? `${reasoning.nextWorkerTitle} · ${reasoning.nextAction}` : reasoning.nextAction);
  row("为什么", reasoning.why);
}

function reasonList(reasoning) {
  const dl = el("dl", { class: "reason" });
  fillReason(dl, reasoning);
  return dl;
}

function renderPlanner(f, now, history, intents = []) {
  const box = f("planner-now");
  if (now) fillReason(box, now);
  else box.replaceChildren(el("p", { class: "muted" }, "暂无决策。"));
  const queue = f("intent-queue");
  queue.replaceChildren();
  const visible = [...intents].reverse().slice(0, 20);
  if (!visible.length) queue.append(el("li", { class: "muted" }, "还没有意图。CEO 在群里调整方向、各岗位发现可行动事项时，会先登记到这里交给 Planner 规划。"));
  for (const item of visible) {
    queue.append(
      el(
        "li",
        {},
        el("time", { class: "meta" }, fmtTime(item.at)),
        `#${item.seq}［${item.kind}］${item.status === "done" ? "✓ 已完成" : "排队中"}｜来自 ${ACTOR_TITLES.get(item.fromActor) || item.fromActor}：${item.text.slice(0, 120)}`,
      ),
    );
  }
  const list = f("planner-history");
  list.replaceChildren();
  if (!history.length) list.append(el("li", { class: "muted" }, "还没有历史决策。"));
  for (const item of history) {
    const details = el("details", openPlanner.has(item.seq) ? { open: "" } : {});
    details.addEventListener("toggle", () => {
      if (details.open) openPlanner.add(item.seq);
      else openPlanner.delete(item.seq);
    });
    details.append(
      el(
        "summary",
        {},
        el("time", { class: "meta" }, fmtTime(item.at)),
        item.nextWorkerTitle ? `下一步找 ${item.nextWorkerTitle}` : item.nextAction,
      ),
      reasonList(item),
    );
    list.append(el("li", {}, details));
  }
}

const INVOKE_LABEL = { running: "进行中", succeeded: "成功", failed: "失败" };

function renderInvocations(f, invocations) {
  const list = f("invocations");
  list.replaceChildren();
  if (!invocations.length) list.append(el("li", { class: "muted" }, "还没有调用记录。"));
  for (const item of invocations) {
    const details = el("details", openInvocation.has(item.seq) ? { open: "" } : {});
    details.addEventListener("toggle", () => {
      if (details.open) openInvocation.add(item.seq);
      else openInvocation.delete(item.seq);
    });
    const statusClass = item.status === "succeeded" ? "ok" : item.status === "failed" ? "bad" : "run";
    details.append(
      el(
        "summary",
        {},
        el("time", { class: "meta" }, fmtTime(item.startedAt)),
        el("strong", {}, item.workerTitle),
        item.task,
        el("span", { class: statusClass }, INVOKE_LABEL[item.status] || item.status),
      ),
      el("p", { class: "meta" }, `调用了：${item.workerTitle}（${item.workerId}）`),
      el("p", {}, "输入"),
      el("pre", {}, item.input || "—"),
      el("p", {}, "产出"),
      el("pre", {}, item.output || item.error || "尚无产出"),
      item.error ? el("p", { class: "bad" }, `失败原因：${item.error}`) : el("span"),
    );
    list.append(el("li", {}, details));
  }
}

function renderHarness(f, harness) {
  const box = f("harness");
  box.replaceChildren();
  if (!harness) return;
  const card = (agent) =>
    el(
      "div",
      { class: `agent ${agent.status}` },
      el("strong", {}, `${agent.title}`),
      el("span", { class: "badge" }, STATUS_LABEL[agent.status] || agent.status),
      el("p", {}, agent.activity || ""),
      el("small", {}, agent.duty || ""),
      agent.tools?.length ? el("small", {}, `工具：${agent.tools.map((t) => TOOL_LABEL[t] || t).join("、")}`) : el("small", {}, agent.kind === "main" ? "只对接 CEO" : "派工与跟踪"),
    );
  box.append(card(harness.main), card(harness.planner));
  for (const w of harness.workers || []) box.append(card(w));
}

function renderDocs(f, handoffs, workspace) {
  const list = f("doc-list");
  const view = f("doc-view");
  const docs = [
    { id: "README.md", title: "README", sub: "项目登记", content: workspace["README.md"] },
    { id: "STATUS.md", title: "STATUS", sub: "阶段与阻塞", content: workspace["STATUS.md"] },
    { id: "decisions/ceo-decisions.md", title: "CEO 决定记录", sub: "D1–D5", content: workspace["decisions/ceo-decisions.md"] },
    { id: "decisions/external-executions.md", title: "对外动作执行记录", sub: "批准后的真实执行结果", content: workspace["decisions/external-executions.md"] },
  ];
  const show = (doc, li) => {
    selectedDoc = doc.id;
    list.querySelectorAll("li").forEach((n) => n.classList.remove("active"));
    li.classList.add("active");
    view.innerHTML = renderMarkdown(doc.content);
  };
  const addItem = (doc) => {
    const li = el("li", {}, doc.title, el("small", {}, doc.sub));
    li.addEventListener("click", () => show(doc, li));
    list.append(li);
    if (selectedDoc === doc.id) show(doc, li);
  };
  list.append(el("li", { class: "group" }, "项目"));
  docs.forEach(addItem);
  const byRole = new Map();
  for (const h of handoffs) {
    if (!byRole.has(h.role)) byRole.set(h.role, []);
    byRole.get(h.role).push(h);
  }
  for (const [role, items] of byRole) {
    list.append(el("li", { class: "group" }, roleLabel(role, current.harness)));
    for (const h of items) {
      addItem({ id: h.path, title: h.title, sub: `${h.path} · ${sourceLabel(h)}`, content: h.content });
    }
  }
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  token = $("#token").value.trim();
  sessionStorage.setItem("ceoToken", token);
  try {
    await showApp();
  } catch (err) {
    showLogin(err.message);
  }
});

$("#logout").addEventListener("click", () => {
  sessionStorage.removeItem("ceoToken");
  token = "";
  showLogin();
});

$("#idea-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const data = Object.fromEntries(new FormData(form));
  if (!data.slug) delete data.slug;
  $("#idea-error").textContent = "";
  try {
    const p = await api("/projects", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    await openProject(p.slug);
  } catch (err) {
    $("#idea-error").textContent = err.message;
  }
});

window.addEventListener("hashchange", () => {
  const slug = location.hash.slice(1);
  if (slug && slug !== current?.project.slug) openProject(slug).catch(() => {});
});

loadHealth();
if (token) showApp().catch((err) => showLogin(err.message));
else showLogin();
