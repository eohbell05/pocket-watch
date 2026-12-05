// =====================================================================
//  Pocket Watch - money & savings tracker (v2)
//  All money is stored in CENTS (whole numbers) so we never get
//  floating-point errors like 0.1 + 0.2 = 0.30000000000000004
// =====================================================================

const STORAGE_KEY = "pocket-data-v2";
const OLD_KEY = "pocket-data-v1";

// ---------- State ----------
// available = money in the bank that's NOT in a savings pot
//             (this still includes money set aside for upcoming payments)
// pots      = savings pots, each with its own balance and optional target
// free to spend = available - payments still due this month
let state = loadState();

function defaultState() {
  return {
    version: 2,
    setupDone: false,
    available: 0,
    pots: [],              // { id, name, balance, target }
    bills: [],             // { id, name, amount, day, repeat, paidThrough: "YYYY-MM" }
    goals: {},             // { "2026-12": 10000 } -> €100 savings goal for Dec 2026
    weeklyLimit: null,     // cents or null
    lowWarn: null,         // warn when free-to-spend drops below this (cents)
    autoSave: { pct: 0, potId: null },  // auto-save rule: % of every pay
    lastMonthPrompt: null,
    transactions: []       // newest first
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return Object.assign(defaultState(), JSON.parse(raw));
    // Upgrade data from the first version of the app
    const old = localStorage.getItem(OLD_KEY);
    if (old) return migrateV1(JSON.parse(old));
  } catch (e) { console.warn("Could not load data", e); }
  return defaultState();
}

function migrateV1(o) {
  const s = Object.assign(defaultState(), {
    setupDone: o.setupDone, available: o.available, goals: o.goals || {},
    lastMonthPrompt: o.lastMonthPrompt, transactions: o.transactions || []
  });
  const pot = { id: uid(), name: "General savings", balance: o.savings || 0, target: null };
  s.pots.push(pot);
  s.transactions.forEach(t => { if (t.type === "save" || t.type === "unsave") t.potId = pot.id; });
  return s;
}

function saveState() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
  catch (e) { toast("Couldn't save on this device"); }
}

// =====================================================================
//  HELPERS
// =====================================================================
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// Turn user text into safe HTML (stops names like "<b>" breaking the page)
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function monthKey(d = new Date()) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
function txMonth(t) { return monthKey(new Date(t.date)); }
function shiftMonth(key, n) {
  const [y, m] = key.split("-").map(Number);
  return monthKey(new Date(y, m - 1 + n, 1));
}
function monthName(key, withYear = true) {
  const [y, m] = key.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-IE", withYear ? { month: "long", year: "numeric" } : { month: "long" });
}
function daysInMonth(key) {
  const [y, m] = key.split("-").map(Number);
  return new Date(y, m, 0).getDate();
}
function ordinal(n) {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
// Monday 00:00 of the current week
function weekStart(d = new Date()) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}

// "12.50" or "12,50" or "€12.5" -> 1250 cents. Returns null if not a valid amount.
function parseCents(text) {
  if (text == null) return null;
  const clean = String(text).replace(/[€\s]/g, "").replace(",", ".");
  if (!/^\d+(\.\d{0,2})?$/.test(clean)) return null;
  return Math.round(parseFloat(clean) * 100);
}

function euro(cents, { sign = false, round = false } = {}) {
  const abs = Math.abs(cents) / 100;
  const d = round ? 0 : 2;
  const s = abs.toLocaleString("en-IE", { minimumFractionDigits: d, maximumFractionDigits: d });
  const prefix = cents < 0 ? "-" : (sign && cents > 0 ? "+" : "");
  return prefix + "€" + s;
}

function addTx(type, amount, note = "", category = "", extra = {}) {
  state.transactions.unshift(Object.assign({
    id: uid(), type, amount, note, category,
    date: (extra.date || new Date()).toISOString()
  }, extra.fields || {}));
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 2400);
}

// =====================================================================
//  CALCULATIONS
// =====================================================================
const potsTotal = () => state.pots.reduce((a, p) => a + p.balance, 0);
const bankTotal = () => state.available + potsTotal();

// Payments that haven't gone out yet this month
function unpaidBills(mk = monthKey()) {
  return state.bills.filter(b => b.paidThrough < mk);
}
const billsDue = () => unpaidBills().reduce((a, b) => a + b.amount, 0);
const freeToSpend = () => state.available - billsDue();

// Totals for a given month
function monthStats(mk) {
  let inn = 0, out = 0, saved = 0;
  const cats = {};
  for (const t of state.transactions) {
    if (txMonth(t) !== mk) continue;
    if (t.type === "income") inn += t.amount;
    if (t.type === "expense") {
      out += t.amount;
      const c = t.category || "Other";
      cats[c] = (cats[c] || 0) + t.amount;
    }
    if (t.type === "save") saved += t.amount;
    if (t.type === "unsave") saved -= t.amount;
  }
  return { inn, out, saved, cats };
}

// Spending this week (monthly payments don't count against the weekly limit)
function spentThisWeek() {
  const start = weekStart().getTime();
  return state.transactions
    .filter(t => t.type === "expense" && !t.billId && new Date(t.date).getTime() >= start)
    .reduce((a, t) => a + t.amount, 0);
}

// Suggest a weekly limit: free money spread over the weeks left this month
function suggestedWeekly() {
  const now = new Date();
  const daysLeft = daysInMonth(monthKey()) - now.getDate() + 1;
  const weeks = Math.max(1, daysLeft / 7);
  return Math.max(0, Math.floor(freeToSpend() / weeks / 100) * 100);
}

// How many months in a row you hit your savings goal
function savingsStreak() {
  let n = 0;
  const cur = monthKey();
  const curGoal = state.goals[cur];
  const curHit = curGoal && monthStats(cur).saved >= curGoal;
  let k = shiftMonth(cur, -1);
  while (state.goals[k] && monthStats(k).saved >= state.goals[k]) { n++; k = shiftMonth(k, -1); }
  return { n: n + (curHit ? 1 : 0), curHit };
}

// "At this rate" estimate for a pot, based on the last 3 months
function potEstimate(pot) {
  if (!pot.target || pot.balance >= pot.target) return null;
  const since = Date.now() - 90 * 864e5;
  let net = 0;
  for (const t of state.transactions) {
    if (t.potId !== pot.id || new Date(t.date).getTime() < since) continue;
    if (t.type === "save") net += t.amount;
    if (t.type === "unsave") net -= t.amount;
  }
  const perMonth = net / 3;
  if (perMonth <= 0) return "Add money regularly to see when you'll reach this";
  const months = Math.ceil((pot.target - pot.balance) / perMonth);
  if (months > 120) return "At this rate it'll take over 10 years";
  return "At this rate you'll hit it around " + monthName(shiftMonth(monthKey(), months));
}

// =====================================================================
//  MONTHLY PAYMENTS: take them off on their due day
//  paidThrough = the last month this payment was taken for.
//  If the app wasn't opened for a while, it catches up on missed months.
// =====================================================================
function processBills() {
  const now = new Date();
  const cur = monthKey(now);
  let paidAny = [];
  for (const b of [...state.bills]) {
    let k = shiftMonth(b.paidThrough, 1);
    while (k <= cur) {
      const day = Math.min(b.day, daysInMonth(k));
      const isPast = k < cur || now.getDate() >= day;
      if (!isPast) break;
      payBill(b, k, day);
      paidAny.push(b.name);
      if (!b.repeat) break;
      k = shiftMonth(k, 1);
    }
  }
  if (paidAny.length) {
    saveState();
    toast("Paid: " + [...new Set(paidAny)].join(", "));
  }
}

function payBill(b, mk, day) {
  const [y, m] = mk.split("-").map(Number);
  state.available -= b.amount;
  addTx("expense", b.amount, b.name, "Bills", { date: new Date(y, m - 1, day, 12), fields: { billId: b.id } });
  b.paidThrough = mk;
  if (!b.repeat) state.bills = state.bills.filter(x => x.id !== b.id);
}

// =====================================================================
//  SETUP FLOW
// =====================================================================
function showSetup() {
  $("#app").classList.add("hidden");
  $("#setup").classList.remove("hidden");
  $("#setup-1").classList.remove("hidden");
  $("#setup-2").classList.add("hidden");
  $("#setup-balance").value = ""; $("#setup-save").value = "";
  setTimeout(() => $("#setup-balance").focus(), 50);
}

$("#setup-next").addEventListener("click", () => {
  const cents = parseCents($("#setup-balance").value);
  if (cents === null) { toast("Enter an amount, e.g. 850 or 850.50"); return; }
  state.available = cents;
  state.pots = [{ id: uid(), name: "General savings", balance: 0, target: null }];
  addTx("start", cents, "Starting balance");
  $("#setup-1").classList.add("hidden");
  $("#setup-2").classList.remove("hidden");
  $("#setup-save-hint").textContent = "You have " + euro(cents) + " right now.";
  setTimeout(() => $("#setup-save").focus(), 50);
});

$("#setup-save-btn").addEventListener("click", () => {
  const cents = parseCents($("#setup-save").value);
  if (cents === null || cents === 0) { toast("Enter how much to save, or tap 'Not this month'"); return; }
  if (cents > state.available) { toast("That's more than you have (" + euro(state.available) + ")"); return; }
  moveToPot(state.pots[0], cents, "Monthly saving");
  state.goals[monthKey()] = cents;
  finishSetup();
});

$("#setup-skip").addEventListener("click", finishSetup);

function finishSetup() {
  state.setupDone = true;
  state.lastMonthPrompt = monthKey();
  saveState();
  $("#setup").classList.add("hidden");
  showApp();
}

// =====================================================================
//  MONEY ACTIONS
// =====================================================================
function ensurePot() {
  if (!state.pots.length) state.pots.push({ id: uid(), name: "General savings", balance: 0, target: null });
  return state.pots[0];
}

function moveToPot(pot, cents, note = "Moved to savings") {
  state.available -= cents;
  pot.balance += cents;
  addTx("save", cents, note || "Moved to " + pot.name, "", { fields: { potId: pot.id } });
}

function takeFromPot(pot, cents, note) {
  pot.balance -= cents;
  state.available += cents;
  addTx("unsave", cents, note || "Taken from " + pot.name, "", { fields: { potId: pot.id } });
}

// =====================================================================
//  NAVIGATION
// =====================================================================
let currentView = "home";
const TITLES = { home: "Pocket Watch", pots: "Savings pots", bills: "Monthly payments", insights: "Insights" };

$$(".tab").forEach(tab => tab.addEventListener("click", () => switchView(tab.dataset.view)));

function switchView(v) {
  currentView = v;
  $$(".tab").forEach(t => t.classList.toggle("on", t.dataset.view === v));
  $$(".view").forEach(s => s.classList.toggle("hidden", s.id !== "view-" + v));
  $("#page-title").textContent = TITLES[v];
  window.scrollTo(0, 0);
  render();
}

function showApp() {
  $("#app").classList.remove("hidden");
  render();
}

function render() {
  renderHome();
  if (currentView === "pots") renderPots();
  if (currentView === "bills") renderBills();
  if (currentView === "insights") renderInsights();
}

// =====================================================================
//  HOME
// =====================================================================
const SVG = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  start: SVG('<circle cx="12" cy="12" r="7"/><path d="M12 8v4l2.5 2"/>'),
  income: SVG('<path d="M12 5v14M5 12h14"/>'),
  expense: SVG('<path d="M5 12h14"/>'),
  save: SVG('<path d="M12 5v14M6 13l6 6 6-6"/>'),
  unsave: SVG('<path d="M12 19V5M6 11l6-6 6 6"/>'),
  adjust: SVG('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
  bill: SVG('<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v4h-4"/>')
};
const CATEGORIES = ["Food", "Going out", "Transport", "Shopping", "Bills", "Rent", "Other"];

function renderHome() {
  const free = freeToSpend();
  const due = billsDue();
  $("#free").textContent = euro(free);
  $("#free").style.color = free < 0 ? "var(--neg)" : "";
  $("#fig-bank").textContent = euro(bankTotal(), { round: true });
  $("#fig-due").textContent = euro(due, { round: true });
  $("#fig-pots").textContent = euro(potsTotal(), { round: true });
  renderDial(free);

  // Low balance warning
  const lw = $("#low-warn");
  if (state.lowWarn != null && free < state.lowWarn) {
    lw.textContent = "Your free money is under " + euro(state.lowWarn, { round: true }) + ". Go easy for a bit.";
    lw.classList.remove("hidden");
  } else lw.classList.add("hidden");

  renderWeekCard();

  // This month
  const mk = monthKey();
  const st = monthStats(mk);
  $("#month-name").textContent = monthName(mk);
  $("#m-in").textContent = euro(st.inn);
  $("#m-out").textContent = euro(st.out);
  $("#m-saved").textContent = euro(st.saved);

  const goal = state.goals[mk];
  if (goal) {
    $("#goal-bar").style.width = Math.max(0, Math.min(100, st.saved / goal * 100)) + "%";
    $("#goal-text").textContent = st.saved >= goal
      ? "Savings goal reached! " + euro(st.saved) + " of " + euro(goal) + ""
      : euro(st.saved) + " of your " + euro(goal) + " savings goal";
  } else {
    $("#goal-bar").style.width = "0%";
    $("#goal-text").textContent = "No savings goal this month. Set one in︎ Settings.";
  }
  const sk = savingsStreak();
  $("#streak").textContent = sk.n > 0 ? sk.n + "-month saving streak" : "";

  renderHistory();
}

// The watch dial: the hand points to today's date in the month,
// the green ring shows how much of this month's spending money is left.
function renderDial(free) {
  const mk = monthKey();
  const now = new Date();
  const dim = daysInMonth(mk);
  const spentMonth = state.transactions
    .filter(t => t.type === "expense" && !t.billId && txMonth(t) === mk)
    .reduce((a, t) => a + t.amount, 0);
  const pool = Math.max(0, free) + spentMonth;
  const frac = pool > 0 ? Math.max(0, Math.min(1, free / pool)) : 0;
  const C = 2 * Math.PI * 74;
  $("#dial-ring").setAttribute("stroke-dasharray", (frac * C).toFixed(1) + " " + C.toFixed(1));
  $("#dial-ring").setAttribute("stroke", frac < 0.2 ? "#A3311F" : "#1F5C4A");
  const ang = (now.getDate() / dim) * 2 * Math.PI;
  $("#dial-hand").setAttribute("x2", (110 + 62 * Math.sin(ang)).toFixed(1));
  $("#dial-hand").setAttribute("y2", (110 - 62 * Math.cos(ang)).toFixed(1));
  const daysLeft = dim - now.getDate();
  const pct = Math.round(frac * 100);
  $("#hero-sub").textContent = free <= 0
    ? "Nothing free until you get paid"
    : pct + "% of " + monthName(mk, false) + "'s money left, " + daysLeft + " day" + (daysLeft === 1 ? "" : "s") + " to go";
  $("#dial").setAttribute("aria-label", "Day " + now.getDate() + " of " + dim + ", " + pct + "% of this month's spending money left");
}

function renderWeekCard() {
  const card = $("#week-card");
  if (state.weeklyLimit == null) {
    card.innerHTML = `
      <p class="label">Weekly spending limit</p>
      <p class="sub" style="margin-top:0">A weekly limit tells you how much you can spend each week without running short.</p>
      <button class="link-btn" id="wk-set">Set a weekly limit →</button>`;
    $("#wk-set").addEventListener("click", openWeeklySheet);
    return;
  }
  const spent = spentThisWeek();
  const left = state.weeklyLimit - spent;
  const pct = Math.min(100, state.weeklyLimit ? spent / state.weeklyLimit * 100 : 100);
  card.classList.toggle("bar-over", left < 0);
  card.innerHTML = `
    <div class="week-top">
      <p class="label">Left to spend this week</p>
      <button class="link-btn" id="wk-edit">Edit</button>
    </div>
    <p class="week-left" style="color:${left < 0 ? "var(--neg)" : ""}">${left < 0 ? euro(-left) + " over" : euro(left)}</p>
    <div class="progress"><div class="fill" style="width:${pct}%"></div></div>
    <p class="sub">${euro(spent)} of ${euro(state.weeklyLimit, { round: true })} spent · resets Monday</p>`;
  $("#wk-edit").addEventListener("click", openWeeklySheet);
}

function renderHistory() {
  const list = $("#history");
  list.innerHTML = "";
  $("#history-empty").classList.toggle("hidden", state.transactions.length > 0);
  for (const t of state.transactions.slice(0, 100)) {
    const li = document.createElement("li");
    const d = new Date(t.date);
    const isOut = t.type === "expense";
    const shown = isOut ? -t.amount : t.amount;
    const isPot = t.type === "save" || t.type === "unsave";
    const colour = isOut || (t.type === "adjust" && t.amount < 0) ? "var(--neg)" : isPot ? "var(--blue)" : "var(--pos)";
    const pot = isPot ? state.pots.find(p => p.id === t.potId) : null;
    const extra = t.category && t.note !== t.category ? " · " + t.category : (pot ? " · " + pot.name : "");
    li.innerHTML = `
      <div class="ico">${t.billId ? ICONS.bill : ICONS[t.type] || ""}</div>
      <div class="info">
        <div class="title">${esc(t.note || t.category || t.type)}</div>
        <div class="date">${d.toLocaleDateString("en-IE", { day: "numeric", month: "short" })}${esc(extra)}</div>
      </div>
      <div class="val" style="color:${colour}">${t.type === "save" ? "→ pot " : t.type === "unsave" ? "← pot " : ""}${euro(shown, { sign: !isPot })}</div>
      <button class="del" aria-label="Delete"></button>`;
    li.querySelector(".del").addEventListener("click", () => confirmDeleteTx(t));
    list.appendChild(li);
  }
}

// Undo a transaction's effect, then remove it
function confirmDeleteTx(t) {
  openSheet({
    title: "Delete this entry?",
    text: (t.note || t.type) + " · " + euro(t.amount) + ". Your balances will be put back as if it never happened.",
    confirmLabel: "Delete", danger: true,
    onConfirm: () => {
      const pot = state.pots.find(p => p.id === t.potId);
      switch (t.type) {
        case "income": case "start": case "adjust": state.available -= t.amount; break;
        case "expense": state.available += t.amount; break;
        case "save": state.available += t.amount; if (pot) pot.balance -= t.amount; break;
        case "unsave": state.available -= t.amount; if (pot) pot.balance += t.amount; break;
      }
      state.transactions = state.transactions.filter(x => x.id !== t.id);
      saveState(); render(); toast("Deleted");
    }
  });
}

// =====================================================================
//  BOTTOM SHEET (one reusable form popup)
// =====================================================================
let sheetConfirm = null;

function openSheet({ title, text = "", body = "", confirmLabel = "Confirm", onConfirm, danger = false, hideConfirm = false, cancelLabel = "Cancel", onCancel = null }) {
  $("#sheet-title").textContent = title;
  $("#sheet-text").textContent = text;
  $("#sheet-text").classList.toggle("hidden", !text);
  $("#sheet-body").innerHTML = body;
  $("#sheet-error").textContent = "";
  const btn = $("#sheet-confirm");
  btn.textContent = confirmLabel;
  btn.className = "btn " + (danger ? "danger" : "primary");
  btn.classList.toggle("hidden", hideConfirm);
  $("#sheet-cancel").textContent = cancelLabel;
  sheetConfirm = onConfirm;
  sheetCancel = onCancel;
  $("#backdrop").classList.remove("hidden");
  $("#sheet").classList.remove("hidden");
  $("#sheet").scrollTop = 0;
  const first = $("#sheet-body input[type=text]");
  if (first) setTimeout(() => first.focus(), 80);
}
let sheetCancel = null;

function closeSheet() {
  $("#backdrop").classList.add("hidden");
  $("#sheet").classList.add("hidden");
  sheetConfirm = null;
}
function sheetError(msg) { $("#sheet-error").textContent = msg; }

$("#sheet-confirm").addEventListener("click", () => {
  const fn = sheetConfirm;
  // onConfirm returns false to keep the sheet open (e.g. bad input)
  if (fn && fn() === false) return;
  if (sheetConfirm === fn) closeSheet(); // only close if the handler didn't open a new sheet
});
function cancelSheet() {
  const fn = sheetCancel;
  sheetCancel = null;
  closeSheet();
  if (fn) fn();
}
$("#sheet-cancel").addEventListener("click", cancelSheet);
$("#backdrop").addEventListener("click", cancelSheet);

const amountField = (id, placeholder = "0.00", value = "") =>
  `<div class="big-input"><span>€</span><input id="${id}" type="text" inputmode="decimal" placeholder="${placeholder}" value="${value}" autocomplete="off"></div>`;

// Chip selector, e.g. choose a pot or category
function chips(group, options, selected) {
  return `<div class="chips" data-group="${group}">${options.map(o =>
    `<button type="button" class="chip${o.value === selected ? " on" : ""}" data-value="${esc(o.value)}">${esc(o.label)}</button>`).join("")}</div>`;
}
function chipValue(group) {
  const on = document.querySelector(`.chips[data-group="${group}"] .chip.on`);
  return on ? on.dataset.value : null;
}
// one listener handles every chip group
$("#sheet-body").addEventListener("click", (e) => {
  const chip = e.target.closest(".chip");
  if (!chip) return;
  chip.parentElement.querySelectorAll(".chip").forEach(c => c.classList.remove("on"));
  chip.classList.add("on");
});

const potChips = (selectedId) => state.pots.length > 1
  ? `<p class="field-label">Which pot?</p>` + chips("pot", state.pots.map(p => ({ value: p.id, label: p.name })), selectedId || state.pots[0].id)
  : "";
const chosenPot = () => state.pots.find(p => p.id === chipValue("pot")) || ensurePot();

function toggleRow(id, title, desc, checked) {
  return `<label class="toggle-row"><div><div class="t">${title}</div><div class="d">${desc}</div></div>
    <span class="switch"><input type="checkbox" id="${id}" ${checked ? "checked" : ""}><span></span></span></label>`;
}

// =====================================================================
//  HOME ACTIONS
// =====================================================================
// ---------- Got paid ----------
$("#btn-income").addEventListener("click", () => {
  openSheet({
    title: "Got paid",
    text: "Add money coming in: wages, money from home, refunds…",
    body: amountField("f-amount") + `<input id="f-note" class="field" placeholder="What was it? (e.g. Wages)">`,
    confirmLabel: "Add money",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (!c) { sheetError("Enter an amount"); return false; }
      state.available += c;
      addTx("income", c, $("#f-note").value.trim() || "Income");
      // Automatic save rule
      const rule = state.autoSave;
      if (rule.pct > 0) {
        const pot = state.pots.find(p => p.id === rule.potId) || ensurePot();
        const amt = Math.min(Math.round(c * rule.pct / 100), Math.max(0, state.available));
        if (amt > 0) moveToPot(pot, amt, "Auto-save " + rule.pct + "%");
        saveState(); render();
        toast("Added " + euro(c) + " · auto-saved " + euro(amt) + " to " + pot.name);
        return;
      }
      saveState(); render(); toast("Added " + euro(c));
      askToSaveAfterPay(c);
    }
  });
});

function askToSaveAfterPay(paid) {
  openSheet({
    title: "Put some away?",
    text: "You just got " + euro(paid) + ". Want to move some into savings now?",
    body: amountField("f-amount") + potChips(),
    confirmLabel: "Save it", cancelLabel: "Not now",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (!c) { sheetError("Enter an amount, or tap Not now"); return false; }
      if (c > state.available) { sheetError("You only have " + euro(state.available) + " available"); return false; }
      const pot = chosenPot();
      moveToPot(pot, c);
      saveState(); render(); toast(euro(c) + " saved to " + pot.name);
    }
  });
}

// ---------- Spent ----------
$("#btn-expense").addEventListener("click", () => {
  openSheet({
    title: "Spent",
    body: amountField("f-amount") +
      chips("cat", CATEGORIES.map(c => ({ value: c, label: c })), null) +
      `<input id="f-note" class="field" placeholder="Note (optional)">`,
    confirmLabel: "Add spending",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (!c) { sheetError("Enter an amount"); return false; }
      const cat = chipValue("cat") || "Other";
      const before = freeToSpend();
      state.available -= c;
      addTx("expense", c, $("#f-note").value.trim() || cat, cat);
      saveState(); render();
      const free = freeToSpend();
      if (free < 0) toast("Heads up: that's eating into your payments money");
      else if (state.lowWarn != null && before >= state.lowWarn && free < state.lowWarn) toast("Free money is now under " + euro(state.lowWarn, { round: true }));
      else if (state.weeklyLimit != null && spentThisWeek() > state.weeklyLimit) toast("You're over this week's limit");
      else toast("Spent " + euro(c));
    }
  });
});

// ---------- Save ----------
$("#btn-save").addEventListener("click", () => openSaveSheet());

function openSaveSheet({ title = "Move to savings", text, setGoal = false } = {}) {
  ensurePot();
  openSheet({
    title,
    text: text || "You have " + euro(freeToSpend()) + " free to spend.",
    body: amountField("f-amount") + potChips(),
    confirmLabel: "Save it", cancelLabel: setGoal ? "Not this month" : "Cancel",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (!c) { sheetError("Enter an amount"); return false; }
      if (c > state.available) { sheetError("You only have " + euro(state.available) + " available"); return false; }
      const pot = chosenPot();
      moveToPot(pot, c, setGoal ? "Monthly saving" : "");
      if (setGoal) state.goals[monthKey()] = c;
      saveState(); render();
      toast(euro(c) + " saved to " + pot.name + (freeToSpend() < 0 ? " (dipping into payments money!)" : ""));
    }
  });
}

// ---------- Can I afford it? ----------
$("#btn-afford").addEventListener("click", () => {
  openSheet({
    title: "Can I afford it?",
    text: "Type the price and Pocket Watch checks it against your free money, your payments and your weekly limit.",
    body: amountField("f-amount") + `<div id="verdict"></div>`,
    confirmLabel: "Check",
    onConfirm: () => {
      const p = parseCents($("#f-amount").value);
      if (!p) { sheetError("Enter a price"); return false; }
      sheetError("");
      $("#verdict").innerHTML = affordVerdict(p);
      return false; // keep the sheet open to show the answer
    }
  });
});

function affordVerdict(p) {
  const free = freeToSpend();
  const weekLeft = state.weeklyLimit != null ? state.weeklyLimit - spentThisWeek() : null;
  if (p > state.available)
    return `<div class="verdict no"><b>No, not right now</b>You only have ${euro(state.available)} outside your savings pots. You'd have to take money out of savings.</div>`;
  if (p > free)
    return `<div class="verdict no"><b>Not really</b>You'd be using ${euro(p - free)} of the money kept for your monthly payments (${euro(billsDue())} still due).</div>`;
  if (weekLeft != null && p > weekLeft)
    return `<div class="verdict maybe"><b>You can, but…</b>It puts you ${euro(p - Math.max(0, weekLeft))} over this week's limit. You'd still have ${euro(free - p)} free this month.</div>`;
  const pctOfFree = free > 0 ? Math.round(p / free * 100) : 100;
  return `<div class="verdict yes"><b>Yes</b>You'd still have ${euro(free - p)} free this month` +
    (weekLeft != null ? ` and ${euro(weekLeft - p)} left this week` : "") +
    `. It's ${pctOfFree}% of your free money.</div>`;
}

// =====================================================================
//  POTS
// =====================================================================
function renderPots() {
  $("#pots-total").textContent = euro(potsTotal());
  const wrap = $("#pots-list");
  wrap.innerHTML = state.pots.map(p => {
    const pct = p.target ? Math.min(100, p.balance / p.target * 100) : 0;
    const est = potEstimate(p);
    return `<div class="pot" data-id="${p.id}">
      <div class="pot-head">
        <span class="pot-name">${esc(p.name)}</span>
        <span class="pot-bal">${euro(p.balance)}</span>
      </div>
      ${p.target ? `
        <div class="progress"><div class="fill" style="width:${pct}%"></div></div>
        <p class="sub">${p.balance >= p.target ? "Target reached! " : Math.floor(pct) + "% of "}${euro(p.target, { round: true })} target</p>
        ${est ? `<p class="sub">${est}</p>` : ""}` : `<p class="sub">No target set</p>`}
      <div class="pot-btns">
        <button class="btn small" data-act="add">Add</button>
        <button class="btn small" data-act="out">Take out</button>
        <button class="btn small" data-act="edit">Edit</button>
      </div>
    </div>`;
  }).join("") || `<p class="muted center">No pots yet.</p>`;

  wrap.querySelectorAll(".pot").forEach(el => {
    const pot = state.pots.find(p => p.id === el.dataset.id);
    el.querySelector('[data-act="add"]').addEventListener("click", () => addToPotSheet(pot));
    el.querySelector('[data-act="out"]').addEventListener("click", () => takeOutSheet(pot));
    el.querySelector('[data-act="edit"]').addEventListener("click", () => potEditSheet(pot));
  });
}

function addToPotSheet(pot) {
  openSheet({
    title: "Add to " + pot.name,
    text: "You have " + euro(freeToSpend()) + " free to spend.",
    body: amountField("f-amount"),
    confirmLabel: "Add to pot",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (!c) { sheetError("Enter an amount"); return false; }
      if (c > state.available) { sheetError("You only have " + euro(state.available) + " available"); return false; }
      moveToPot(pot, c);
      saveState(); render(); toast(euro(c) + " added to " + pot.name);
    }
  });
}

function takeOutSheet(pot) {
  if (pot.balance <= 0) { toast("This pot is empty"); return; }
  openSheet({
    title: "Take out of " + pot.name,
    text: "There's " + euro(pot.balance) + " in this pot. This moves it back to spending money.",
    body: amountField("f-amount"),
    confirmLabel: "Take out",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (!c) { sheetError("Enter an amount"); return false; }
      if (c > pot.balance) { sheetError("Only " + euro(pot.balance) + " in this pot"); return false; }
      takeFromPot(pot, c);
      saveState(); render(); toast(euro(c) + " moved back to spending");
    }
  });
}

function potForm(pot = {}) {
  return `<p class="field-label">Name</p>
    <input id="f-name" class="field" type="text" placeholder="e.g. Car, Holiday, Emergency fund" value="${esc(pot.name || "")}">
    <p class="field-label">Target (optional)</p>
    ${amountField("f-target", "0", pot.target ? (pot.target / 100).toString() : "")}`;
}

$("#btn-new-pot").addEventListener("click", () => {
  openSheet({
    title: "New savings pot",
    body: potForm(),
    confirmLabel: "Create pot",
    onConfirm: () => {
      const name = $("#f-name").value.trim();
      if (!name) { sheetError("Give the pot a name"); return false; }
      const tv = $("#f-target").value.trim();
      const target = tv ? parseCents(tv) : null;
      if (tv && !target) { sheetError("Target should be an amount, e.g. 2000"); return false; }
      state.pots.push({ id: uid(), name, balance: 0, target });
      saveState(); render(); toast("Created " + name);
    }
  });
});

function potEditSheet(pot) {
  openSheet({
    title: "Edit pot",
    body: potForm(pot) + `<button class="btn danger" id="f-del-pot">Delete this pot</button>`,
    confirmLabel: "Save changes",
    onConfirm: () => {
      const name = $("#f-name").value.trim();
      if (!name) { sheetError("Give the pot a name"); return false; }
      const tv = $("#f-target").value.trim();
      const target = tv ? parseCents(tv) : null;
      if (tv && !target) { sheetError("Target should be an amount, e.g. 2000"); return false; }
      pot.name = name; pot.target = target;
      saveState(); render(); toast("Saved");
    }
  });
  $("#f-del-pot").addEventListener("click", () => {
    openSheet({
      title: "Delete " + pot.name + "?",
      text: pot.balance > 0 ? "The " + euro(pot.balance) + " inside goes back to your spending money." : "This pot is empty.",
      confirmLabel: "Delete pot", danger: true,
      onConfirm: () => {
        if (pot.balance > 0) takeFromPot(pot, pot.balance, "Closed " + pot.name);
        state.pots = state.pots.filter(p => p.id !== pot.id);
        if (state.autoSave.potId === pot.id) state.autoSave.potId = state.pots[0] ? state.pots[0].id : null;
        saveState(); render(); toast("Pot deleted");
      }
    });
  });
}

// =====================================================================
//  MONTHLY PAYMENTS
// =====================================================================
function renderBills() {
  const mk = monthKey();
  const monthly = state.bills.filter(b => b.repeat).reduce((a, b) => a + b.amount, 0);
  $("#bills-total").textContent = euro(monthly) + " / month";
  const due = billsDue();
  $("#bills-sub").textContent = due ? euro(due) + " still to go out in " + monthName(mk, false) : "All paid for " + monthName(mk, false) + "";

  const list = $("#bills-list");
  const sorted = [...state.bills].sort((a, b) => a.day - b.day);
  $("#bills-empty").classList.toggle("hidden", sorted.length > 0);
  const today = new Date().getDate();
  list.innerHTML = sorted.map(b => {
    const paid = b.paidThrough >= mk;
    const day = Math.min(b.day, daysInMonth(mk));
    const inDays = day - today;
    const status = paid ? `<span class="badge paid">Paid</span>`
      : `<span class="badge due">${inDays <= 0 ? "Due today" : inDays === 1 ? "Tomorrow" : "In " + inDays + " days"}</span>`;
    return `<li data-id="${b.id}">
      <div class="info">
        <div class="title">${esc(b.name)}</div>
        <div class="meta">${b.repeat ? "Every month on the " + ordinal(b.day) : "Once, on the " + ordinal(b.day)} ${status}</div>
      </div>
      <div class="val">${euro(b.amount)}</div>
      <button class="del-btn">Delete</button>
    </li>`;
  }).join("");

  list.querySelectorAll("li").forEach(li => {
    const b = state.bills.find(x => x.id === li.dataset.id);
    li.querySelector(".del-btn").addEventListener("click", () => {
      openSheet({
        title: "Delete " + b.name + "?",
        text: "Cancelled it? Pocket Watch will stop taking it off from now on. Past payments stay in your history.",
        confirmLabel: "Delete payment", danger: true,
        onConfirm: () => {
          state.bills = state.bills.filter(x => x.id !== b.id);
          saveState(); render(); toast(b.name + " deleted");
        }
      });
    });
  });
}

$("#btn-new-bill").addEventListener("click", () => {
  openSheet({
    title: "Add a monthly payment",
    text: "Things that go out no matter what: rent, phone bill, Spotify, gym…",
    body: `<p class="field-label">What is it?</p>
      <input id="f-name" class="field" type="text" placeholder="e.g. Rent, Phone, Netflix">
      <p class="field-label">How much?</p>
      ${amountField("f-amount")}
      <p class="field-label">Which day of the month does it go out?</p>
      <input id="f-day" class="field" type="number" inputmode="numeric" min="1" max="31" placeholder="e.g. 1 for the 1st">
      ${toggleRow("f-repeat", "Keep it saved", "Repeat every month so you don't have to enter it again", true)}
      <p class="hint" id="f-day-hint"></p>`,
    confirmLabel: "Add payment",
    onConfirm: () => {
      const name = $("#f-name").value.trim();
      const amount = parseCents($("#f-amount").value);
      const day = parseInt($("#f-day").value, 10);
      if (!name) { sheetError("What's the payment called?"); return false; }
      if (!amount) { sheetError("Enter the amount"); return false; }
      if (!(day >= 1 && day <= 31)) { sheetError("Day should be between 1 and 31"); return false; }
      const repeat = $("#f-repeat").checked;
      const mk = monthKey();
      // If the day has already passed this month, assume it's already been paid this month
      const passed = new Date().getDate() >= Math.min(day, daysInMonth(mk));
      state.bills.push({ id: uid(), name, amount, day, repeat, paidThrough: passed ? mk : shiftMonth(mk, -1) });
      saveState(); render();
      toast(passed ? name + " added. Starts next month" : name + " added. " + euro(amount) + " kept aside");
    }
  });
  const hint = () => {
    const d = parseInt($("#f-day").value, 10);
    $("#f-day-hint").textContent = d >= 1 && d <= 31
      ? (new Date().getDate() >= d ? "The " + ordinal(d) + " has passed, so we'll treat this month as paid and start next month."
        : "Pocket Watch will keep this aside and take it off on the " + ordinal(d) + ".")
      : "";
  };
  $("#f-day").addEventListener("input", hint);
});

// =====================================================================
//  INSIGHTS
// =====================================================================
let insMonth = monthKey();
$("#ins-prev").addEventListener("click", () => { insMonth = shiftMonth(insMonth, -1); renderInsights(); });
$("#ins-next").addEventListener("click", () => { if (insMonth < monthKey()) { insMonth = shiftMonth(insMonth, 1); renderInsights(); } });

function deltaText(now, before, lowerIsGood = false) {
  if (!before) return "";
  const pct = Math.round((now - before) / before * 100);
  if (pct === 0) return "same as last month";
  const good = lowerIsGood ? pct < 0 : pct > 0;
  return `<span style="color:${good ? "var(--pos)" : "var(--neg)"}">${pct > 0 ? "▲" : "▼"} ${Math.abs(pct)}%</span> vs last month`;
}

function renderInsights() {
  const mk = insMonth;
  const st = monthStats(mk);
  const prev = monthStats(shiftMonth(mk, -1));
  $("#ins-month").textContent = monthName(mk);
  $("#ins-next").style.visibility = mk < monthKey() ? "visible" : "hidden";
  $("#i-in").textContent = euro(st.inn, { round: true });
  $("#i-out").textContent = euro(st.out, { round: true });
  $("#i-saved").textContent = euro(st.saved, { round: true });
  $("#i-in-d").innerHTML = deltaText(st.inn, prev.inn);
  $("#i-out-d").innerHTML = deltaText(st.out, prev.out, true);
  $("#i-saved-d").innerHTML = deltaText(st.saved, prev.saved);

  const cats = Object.entries(st.cats).sort((a, b) => b[1] - a[1]);
  const max = cats.length ? cats[0][1] : 1;
  $("#cat-bars").innerHTML = cats.length ? cats.map(([c, v]) => `
    <div class="cat-row">
      <div class="cat-top"><span>${esc(c)}</span><b>${euro(v)} · ${Math.round(v / st.out * 100)}%</b></div>
      <div class="cat-track"><div class="fill" style="width:${v / max * 100}%"></div></div>
    </div>`).join("") : `<p class="sub">No spending logged in ${monthName(mk, false)}.</p>`;

  $("#review").textContent = monthReview(mk);
}

function monthReview(mk) {
  const st = monthStats(mk);
  const prev = monthStats(shiftMonth(mk, -1));
  const name = monthName(mk, false);
  const isCur = mk === monthKey();
  if (!st.inn && !st.out && !st.saved) return "Nothing logged in " + name + ".";
  const parts = [];
  parts.push(`${isCur ? "So far in " + name + " you've" : "In " + name + " you"} got ${euro(st.inn, { round: true })}, spent ${euro(st.out, { round: true })} and saved ${euro(st.saved, { round: true })}.`);
  const cats = Object.entries(st.cats).sort((a, b) => b[1] - a[1]);
  if (cats.length) parts.push(`Most of your spending went on ${cats[0][0]} (${euro(cats[0][1], { round: true })}).`);
  const goal = state.goals[mk];
  if (goal) parts.push(st.saved >= goal ? `You hit your ${euro(goal, { round: true })} savings goal. Nice one.`
    : isCur ? `You're ${euro(goal - st.saved, { round: true })} away from your ${euro(goal, { round: true })} savings goal.`
    : `You were ${euro(goal - st.saved, { round: true })} short of your ${euro(goal, { round: true })} savings goal.`);
  if (prev.out && !isCur) {
    const diff = st.out - prev.out;
    parts.push(diff <= 0 ? `You spent ${euro(-diff, { round: true })} less than the month before.` : `You spent ${euro(diff, { round: true })} more than the month before.`);
  }
  return parts.join(" ");
}

// =====================================================================
//  SETTINGS
// =====================================================================
$("#open-settings").addEventListener("click", openSettings);

function openSettings() {
  const rule = state.autoSave;
  openSheet({
    title: "Settings",
    body: `<div class="settings-list">
      <button class="btn" id="s-balance">Update my bank balance</button>
      <button class="btn" id="s-goal">This month's savings goal</button>
      <button class="btn" id="s-weekly">Weekly spending limit${state.weeklyLimit != null ? " (" + euro(state.weeklyLimit, { round: true }) + ")" : ""}</button>
      <button class="btn" id="s-low">Low balance warning${state.lowWarn != null ? " (" + euro(state.lowWarn, { round: true }) + ")" : ""}</button>
      <button class="btn" id="s-auto">Auto-save rule${rule.pct > 0 ? " (" + rule.pct + "%)" : " (off)"}</button>
      <button class="btn" id="s-export">Back up my data</button>
      <button class="btn" id="s-import">Restore from backup</button>
      <button class="btn danger" id="s-reset">Start over</button>
      <input type="file" id="s-file" accept="application/json,.json" class="hidden">
    </div>`,
    hideConfirm: true, cancelLabel: "Close"
  });
  $("#s-balance").addEventListener("click", openBalanceSheet);
  $("#s-goal").addEventListener("click", openGoalSheet);
  $("#s-weekly").addEventListener("click", openWeeklySheet);
  $("#s-low").addEventListener("click", openLowSheet);
  $("#s-auto").addEventListener("click", openAutoSheet);
  $("#s-export").addEventListener("click", exportData);
  $("#s-import").addEventListener("click", () => $("#s-file").click());
  $("#s-file").addEventListener("change", importData);
  $("#s-reset").addEventListener("click", confirmReset);
}

function openBalanceSheet() {
  openSheet({
    title: "Update bank balance",
    text: "Enter exactly what your bank app shows now. Your pots (" + euro(potsTotal()) + ") stay the same; the difference goes to spending money.",
    body: amountField("f-amount"),
    confirmLabel: "Update",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (c === null) { sheetError("Enter an amount"); return false; }
      const diff = c - bankTotal();
      if (diff === 0) { toast("Already matches"); return; }
      state.available += diff;
      addTx("adjust", diff, "Balance correction");
      saveState(); render(); toast("Balance updated");
    }
  });
}

function openGoalSheet() {
  const current = state.goals[monthKey()];
  openSheet({
    title: "Savings goal for " + monthName(monthKey()),
    text: current ? "Current goal: " + euro(current) : "How much do you want to save this month in total?",
    body: amountField("f-amount"),
    confirmLabel: "Set goal",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (!c) { sheetError("Enter an amount"); return false; }
      state.goals[monthKey()] = c;
      saveState(); render(); toast("Goal set: " + euro(c));
    }
  });
}

function openWeeklySheet() {
  const sug = suggestedWeekly();
  openSheet({
    title: "Weekly spending limit",
    text: "Based on your free money and the weeks left this month, about " + euro(sug, { round: true }) + " a week would get you to the end of the month.",
    body: amountField("f-amount", (sug / 100).toString(), state.weeklyLimit != null ? (state.weeklyLimit / 100).toString() : "") +
      (state.weeklyLimit != null ? `<button class="btn ghost" id="f-off">Turn off weekly limit</button>` : ""),
    confirmLabel: "Set limit",
    onConfirm: () => {
      const v = $("#f-amount").value.trim();
      const c = v ? parseCents(v) : sug;
      if (!c) { sheetError("Enter an amount"); return false; }
      state.weeklyLimit = c;
      saveState(); render(); toast("Weekly limit: " + euro(c, { round: true }));
    }
  });
  const off = $("#f-off");
  if (off) off.addEventListener("click", () => { state.weeklyLimit = null; saveState(); closeSheet(); render(); toast("Weekly limit off"); });
}

function openLowSheet() {
  openSheet({
    title: "Low balance warning",
    text: "Pocket Watch warns you when your free-to-spend money drops below this amount.",
    body: amountField("f-amount", "100", state.lowWarn != null ? (state.lowWarn / 100).toString() : "") +
      (state.lowWarn != null ? `<button class="btn ghost" id="f-off">Turn off warning</button>` : ""),
    confirmLabel: "Set warning",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (c === null) { sheetError("Enter an amount"); return false; }
      state.lowWarn = c;
      saveState(); render(); toast("Warning set at " + euro(c, { round: true }));
    }
  });
  const off = $("#f-off");
  if (off) off.addEventListener("click", () => { state.lowWarn = null; saveState(); closeSheet(); render(); toast("Warning off"); });
}

function openAutoSheet() {
  ensurePot();
  const rule = state.autoSave;
  openSheet({
    title: "Auto-save rule",
    text: "Every time you log pay, Pocket Watch moves this % into a pot for you automatically.",
    body: `<p class="field-label">How much of each pay?</p>` +
      chips("pct", [0, 5, 10, 15, 20, 25].map(n => ({ value: String(n), label: n ? n + "%" : "Off" })), String(rule.pct)) +
      `<p class="field-label">Into which pot?</p>` +
      chips("pot", state.pots.map(p => ({ value: p.id, label: p.name })), rule.potId || state.pots[0].id),
    confirmLabel: "Save rule",
    onConfirm: () => {
      state.autoSave = { pct: parseInt(chipValue("pct") || "0", 10), potId: chipValue("pot") };
      saveState(); render();
      toast(state.autoSave.pct ? "Auto-saving " + state.autoSave.pct + "% of every pay" : "Auto-save off");
    }
  });
}

function exportData() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const name = "pocket-watch-backup-" + monthKey() + "-" + String(new Date().getDate()).padStart(2, "0") + ".json";
  const file = new File([blob], name, { type: "application/json" });
  // On iPhone this opens the share sheet so you can save to Files / send to yourself
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: "Pocket Watch backup" }).catch(() => {});
  } else {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
}

function importData(e) {
  const f = e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (typeof data.available !== "number" || !Array.isArray(data.transactions)) throw new Error("bad file");
      state = data.version === 2 ? Object.assign(defaultState(), data) : migrateV1(data);
      saveState(); closeSheet(); showApp(); toast("Backup restored");
    } catch { toast("That file isn't a Pocket Watch backup"); }
  };
  reader.readAsText(f);
}

function confirmReset() {
  openSheet({
    title: "Start over?",
    text: "This deletes all your entries, pots and payments on this phone. Back up first if you might want them.",
    confirmLabel: "Delete everything", danger: true,
    onConfirm: () => {
      state = defaultState();
      saveState();
      switchView("home");
      showSetup();
    }
  });
}

// =====================================================================
//  NEW MONTH: show last month's review, then ask about saving
// =====================================================================
function checkNewMonth() {
  const mk = monthKey();
  if (!state.setupDone || state.lastMonthPrompt === mk) return;
  const last = shiftMonth(mk, -1);
  state.lastMonthPrompt = mk;
  saveState();
  const askSave = () => openSaveSheet({
    title: "New month! Want to save?",
    text: "It's " + monthName(mk) + ". You have " + euro(freeToSpend()) + " free. How much do you want to put away this month?",
    setGoal: true
  });
  const st = monthStats(last);
  if (st.inn || st.out || st.saved) {
    openSheet({
      title: monthName(last, false) + " in review",
      text: monthReview(last),
      confirmLabel: "Next",
      cancelLabel: "Close",
      onConfirm: () => { askSave(); }
    });
  } else askSave();
}

// =====================================================================
//  APPLE PAY QUICK LOG: "How much was that?"
//  An iPhone Shortcuts automation runs whenever you pay with Apple Pay
//  and opens Pocket Watch with a link like:
//    webapp://eohbell05.github.io/pocket-watch/?spent=4.50&at=Costa
//  The app spots ?spent= in the link and pops up a ready-filled form.
// =====================================================================

// Shortcuts may send the amount as "€4.50", "4,50 €", "EUR 1,234.56"...
function parseLooseCents(text) {
  if (text == null) return null;
  let s = String(text).replace(/[^\d.,]/g, "");
  if (!s) return null;
  if (s.includes(".") && s.includes(",")) s = s.replace(/,/g, "");     // 1,234.56
  else if (/,\d{1,2}$/.test(s)) s = s.replace(",", ".");                // 4,50
  else s = s.replace(/,/g, "");                                         // 1,234
  return parseCents(s);
}

// Guess a category from the shop name (you can still change it)
const MERCHANT_CATS = [
  [/tesco|lidl|aldi|dunnes|supervalu|centra|spar|londis|mace|marks|m&s|eurospar|costcutter|daybreak/i, "Food"],
  [/costa|starbucks|insomnia|caf[eé]|coffee|mcdonald|burger|supermac|domino|pizza|subway|kfc|nando|eddie rocket|bar\b|pub|bewley|deliveroo|just eat|tim hortons|pret/i, "Going out"],
  [/leap|bus|rail|irish rail|luas|citylink|gobus|uber|bolt|freenow|taxi|circle k|applegreen|maxol|texaco|topaz|parking|toll|ryanair|aer lingus/i, "Transport"],
  [/penneys|primark|zara|h&m|next|tk ?maxx|jd sports|smyths|boots|amazon|argos|harvey norman|currys|ikea|asos|shein|apple\.com|app store/i, "Shopping"]
];
function guessCategory(merchant) {
  if (!merchant) return null;
  const hit = MERCHANT_CATS.find(([re]) => re.test(merchant));
  return hit ? hit[1] : null;
}

const isInstalledApp = () =>
  window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;

// Returns true if the link asked for a quick log (so other popups can wait)
function handleQuickLog() {
  const params = new URLSearchParams(location.search);
  if (!params.has("spent")) return false;
  const cents = parseLooseCents(params.get("spent"));
  const merchant = (params.get("at") || "").trim().slice(0, 60);
  // Remove ?spent=... from the address so a refresh can't log it twice
  history.replaceState(null, "", location.pathname + location.hash);

  // The link opened in Safari instead of the home-screen app.
  // Safari keeps separate data, so logging here would go to the wrong place.
  if (!state.setupDone) {
    if (!isInstalledApp()) {
      toast("This opened in Safari, not your Pocket Watch app. Check the shortcut link starts with webapp://");
    }
    return false;
  }
  openQuickLog(cents, merchant);
  return true;
}

// ---------- "Just paid?" banner (backup when iPhone drops ?spent= from the link) ----------
// The Shortcut copies "PW:4.50|Costa" to the clipboard, then opens the app.
// Web apps can only read the clipboard when you tap something, so the app
// shows a banner for a couple of minutes each time it's opened.
let bannerTimer;
function showQuickBanner() {
  if (!state.setupDone) return;
  $("#quick-banner").classList.remove("hidden");
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(hideQuickBanner, 2 * 60e3);
}
function hideQuickBanner() { $("#quick-banner").classList.add("hidden"); }

function parseClipPayment(text) {
  // "PW:€4.50|Costa", or without the | if it was left out: "PW:€4.50Costa"
  const m = /PW:([^|\n]*)\|([^\n]*)/.exec(text || "") ||
            /PW:\s*((?:EUR|€)?\s*\d[\d.,]*\d?(?:\s*(?:€|EUR))?)([^\n]*)/i.exec(text || "");
  if (!m) return null;
  let merchant = m[2].trim();
  try { merchant = decodeURIComponent(merchant); } catch {}
  return { cents: parseLooseCents(m[1]), merchant: merchant.slice(0, 60) };
}

$("#quick-close").addEventListener("click", hideQuickBanner);
$("#quick-open").addEventListener("click", async () => {
  hideQuickBanner();
  let pay = null;
  try {
    // iPhone shows a small "Paste" button here; tap it to bring the payment in
    if (navigator.clipboard && navigator.clipboard.readText) pay = parseClipPayment(await navigator.clipboard.readText());
  } catch { /* clipboard blocked or Paste not tapped: just ask for the amount */ }
  openQuickLog(pay ? pay.cents : null, pay ? pay.merchant : "");
});

function openQuickLog(cents, merchant) {
  // Already logged the same thing in the last 3 minutes? (e.g. the link opened twice)
  const recent = state.transactions.find(t =>
    t.type === "expense" && t.amount === cents && Date.now() - new Date(t.date).getTime() < 3 * 60e3 &&
    (!merchant || t.note === merchant));

  const guess = guessCategory(merchant);
  const where = merchant ? " at " + merchant : "";
  openSheet({
    title: "How much was that?",
    text: (cents ? "You just paid " + euro(cents) + where + " with Apple Pay." : "You just paid" + where + " with Apple Pay.") +
      (recent ? " It looks like you've already logged this one." : " Check the amount and pick what it was for."),
    body: amountField("f-amount", "0.00", cents ? (cents / 100).toFixed(2) : "") +
      chips("cat", CATEGORIES.map(c => ({ value: c, label: c })), guess) +
      `<input id="f-note" class="field" placeholder="Note (optional)" value="${esc(merchant)}">`,
    confirmLabel: "Log it",
    cancelLabel: "Skip",
    onConfirm: () => {
      const c = parseCents($("#f-amount").value);
      if (!c) { sheetError("Enter an amount"); return false; }
      const cat = chipValue("cat") || "Other";
      state.available -= c;
      addTx("expense", c, $("#f-note").value.trim() || cat, cat, { fields: { via: "applepay" } });
      saveState(); render();
      const free = freeToSpend();
      if (free < 0) toast("Logged. Heads up: that's eating into your payments money");
      else if (state.weeklyLimit != null && spentThisWeek() > state.weeklyLimit) toast("Logged. You're over this week's limit");
      else toast("Logged " + euro(c) + " · " + euro(free) + " free to spend");
    }
  });
}

// =====================================================================
//  START
// =====================================================================
if (state.setupDone) {
  processBills();
  showApp();
  if (!handleQuickLog()) { showQuickBanner(); checkNewMonth(); }
} else {
  showSetup();
  handleQuickLog();
}

// Re-check when the app is reopened from the background (e.g. on payday or the 1st)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.setupDone) {
    processBills(); render();
    if (!handleQuickLog()) { showQuickBanner(); checkNewMonth(); }
  }
});

// Register the service worker so the app works offline
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
