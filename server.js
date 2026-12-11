// Servidor do site da KYVON + área privada do Financeiro.
// Variáveis no Railway:
//   DATABASE_URL     -> referência ao PostgreSQL (${{Postgres.DATABASE_URL}})
//   FINANCEIRO_SENHA -> senha para abrir /financeiro (escolha uma senha forte)
// O site público continua funcionando mesmo sem o banco configurado.

const express = require("express");
const { Pool, types } = require("pg");
const path = require("path");
const crypto = require("crypto");

types.setTypeParser(1082, (v) => v);              // date -> "AAAA-MM-DD"
types.setTypeParser(1700, (v) => parseFloat(v));  // numeric -> número

const SENHA = process.env.FINANCEIRO_SENHA || "";
const FUSO = "America/Fortaleza";
if (!SENHA) console.warn("ATENÇÃO: defina a variável FINANCEIRO_SENHA no Railway.");

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSL === "true" ? { rejectUnauthorized: false } : false
    })
  : null;
if (!pool) console.warn("ATENÇÃO: DATABASE_URL não configurada; o Financeiro fica desligado.");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "300kb" }));

// ===== Site público: só estes arquivos podem ser abertos =====
const PUBLICOS = {
  "/": "index.html",
  "/index.html": "index.html",
  "/style.css": "style.css",
  "/script.js": "script.js",
  "/thaylon.jpg": "thaylon.jpg"
};
for (const [rota, arquivo] of Object.entries(PUBLICOS)) {
  app.get(rota, (req, res) => {
    res.set("Cache-Control", "no-cache");
    res.sendFile(path.join(__dirname, arquivo));
  });
}

// ===== Página do Financeiro (escondida, sem link no site) =====
app.get(["/financeiro", "/financeiro/"], (req, res) => {
  res.set({
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer"
  });
  res.sendFile(path.join(__dirname, "financeiro.html"));
});

// ===== Proteção por senha (com bloqueio contra tentativas repetidas) =====
const tentativas = new Map(); // ip -> { erros, ate }
function ipDe(req) {
  return String(req.get("x-forwarded-for") || req.ip || "").split(",")[0].trim();
}
function senhaConfere(recebida) {
  if (!SENHA) return false;
  const a = crypto.createHash("sha256").update(String(recebida || "")).digest();
  const b = crypto.createHash("sha256").update(SENHA).digest();
  return crypto.timingSafeEqual(a, b);
}
function exigeSenha(req, res, next) {
  const ip = ipDe(req);
  const t = tentativas.get(ip);
  if (t && t.ate && t.ate > Date.now()) {
    return res.status(429).json({ erro: "Muitas tentativas. Espere 15 minutos." });
  }
  if (!senhaConfere(req.get("x-senha"))) {
    const atual = t && (!t.ate || t.ate > Date.now()) ? t : { erros: 0 };
    atual.erros += 1;
    atual.ate = atual.erros >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
    tentativas.set(ip, atual);
    return res.status(401).json({ erro: "Senha incorreta" });
  }
  tentativas.delete(ip);
  if (!pool) return res.status(503).json({ erro: "Banco de dados não configurado no Railway." });
  next();
}

// ===== Utilitários =====
function texto(v, max = 200) {
  return String(v ?? "").trim().slice(0, max);
}
function dinheiro(v) {
  let n = typeof v === "number" ? v : NaN;
  if (Number.isNaN(n)) {
    const s = String(v ?? "").trim();
    n = s.includes(",") ? Number(s.replace(/\./g, "").replace(",", ".")) : Number(s);
  }
  if (!Number.isFinite(n) || n < 0) n = 0;
  return Math.round(n * 100) / 100;
}
function data(v) {
  const s = String(v ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function mesValido(v) {
  const s = String(v ?? "");
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(s) ? s : null;
}
function falha(res, erro) {
  console.error(erro);
  res.status(erro.cliente ? 400 : 500).json({ erro: erro.cliente ? erro.message : "Erro no servidor" });
}
function erroCliente(msg) {
  const e = new Error(msg);
  e.cliente = true;
  return e;
}

// ===== Banco de dados =====
async function prepararBanco() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS fin_clientes (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      whatsapp TEXT,
      servico TEXT,
      mensalidade NUMERIC(10,2) NOT NULL DEFAULT 0,
      dia_vencimento INT,
      ativo BOOLEAN NOT NULL DEFAULT true,
      obs TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS fin_pagamentos (
      id SERIAL PRIMARY KEY,
      cliente_id INT REFERENCES fin_clientes(id) ON DELETE SET NULL,
      cliente_nome TEXT NOT NULL,
      tipo TEXT NOT NULL DEFAULT 'Outro',
      descricao TEXT,
      valor NUMERIC(10,2) NOT NULL,
      vencimento DATE,
      pago BOOLEAN NOT NULL DEFAULT false,
      pago_em DATE,
      forma TEXT,
      referencia TEXT,
      obs TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS fin_mensalidade_unica
      ON fin_pagamentos (cliente_id, referencia) WHERE tipo = 'Mensalidade';
    CREATE UNIQUE INDEX IF NOT EXISTS fin_semanal_unica
      ON fin_pagamentos (cliente_id, referencia) WHERE tipo = 'Pagamento semanal';
    ALTER TABLE fin_clientes ADD COLUMN IF NOT EXISTS periodicidade TEXT NOT NULL DEFAULT 'mensal';
    ALTER TABLE fin_clientes ADD COLUMN IF NOT EXISTS dia_semana INT;
    ALTER TABLE fin_clientes ADD COLUMN IF NOT EXISTS data_inicio DATE;
    ALTER TABLE fin_clientes ADD COLUMN IF NOT EXISTS data_fim DATE;
    ALTER TABLE fin_pagamentos ADD COLUMN IF NOT EXISTS desconto NUMERIC(10,2) NOT NULL DEFAULT 0;
    ALTER TABLE fin_clientes ADD COLUMN IF NOT EXISTS recessos JSONB NOT NULL DEFAULT '[]';
    CREATE TABLE IF NOT EXISTS fin_config (
      chave TEXT PRIMARY KEY,
      valor TEXT
    );
  `);
}

const TIPOS = ["Mensalidade", "Pagamento semanal", "Pagamento único", "Taxa de criação (50% início)", "Taxa de criação (50% entrega)", "Site sem mensalidade", "Marketing digital", "Sistema / app", "Outro"];
const FORMAS = ["Pix", "Cartão de débito", "Cartão de crédito", "Dinheiro", "Outro"];

function lerCliente(b) {
  const nome = texto(b.nome, 120);
  if (!nome) throw erroCliente("Informe o nome do cliente.");
  let dia = parseInt(b.dia_vencimento, 10);
  if (!(dia >= 1 && dia <= 31)) dia = null;
  const periodicidade = b.periodicidade === "semanal" ? "semanal" : "mensal";
  let diaSemana = parseInt(b.dia_semana, 10);
  if (!(diaSemana >= 0 && diaSemana <= 6)) diaSemana = periodicidade === "semanal" ? 5 : null;
  return [nome, texto(b.whatsapp, 30), texto(b.servico, 120), dinheiro(b.mensalidade), dia, b.ativo !== false, texto(b.obs, 500), periodicidade, diaSemana, data(b.data_inicio), data(b.data_fim), JSON.stringify(lerRecessos(b.recessos))];
}

// Recessos: períodos em que o cliente não é atendido nem paga. [{ inicio, fim }]
function lerRecessos(lista) {
  if (!Array.isArray(lista)) return [];
  return lista
    .map((r) => ({ inicio: data(r?.inicio), fim: data(r?.fim) }))
    .filter((r) => r.inicio && r.fim && r.inicio <= r.fim)
    .sort((a, b) => (a.inicio < b.inicio ? -1 : 1))
    .slice(0, 30);
}

// O cliente deve ser cobrado nessa data? (depois do início, antes de parar e fora dos recessos)
function cobravel(c, venc) {
  if (c.data_inicio && venc < c.data_inicio) return false;
  if (c.data_fim && venc > c.data_fim) return false;
  return !(c.recessos || []).some((r) => venc >= r.inicio && venc <= r.fim);
}

async function lerPagamento(b) {
  // b.valor = valor cheio; b.desconto = desconto em R$. Guardamos o valor final (o que entra no caixa).
  const cheio = dinheiro(b.valor);
  if (!(cheio > 0)) throw erroCliente("Informe um valor maior que zero.");
  const desconto = dinheiro(b.desconto);
  if (desconto > cheio) throw erroCliente("O desconto não pode ser maior que o valor.");
  const valor = Math.round((cheio - desconto) * 100) / 100;
  let clienteId = parseInt(b.cliente_id, 10) || null;
  let nome = texto(b.cliente_nome, 120);
  if (clienteId) {
    const r = await pool.query("SELECT nome FROM fin_clientes WHERE id = $1", [clienteId]);
    if (r.rows[0]) nome = r.rows[0].nome;
    else clienteId = null;
  }
  if (!nome) throw erroCliente("Informe o cliente.");
  const tipo = TIPOS.includes(b.tipo) ? b.tipo : "Outro";
  const pago = Boolean(b.pago);
  const vencimento = data(b.vencimento) || (pago ? null : hojeLocal());
  const pagoEm = pago ? data(b.pago_em) || hojeLocal() : null;
  const forma = pago ? (FORMAS.includes(b.forma) ? b.forma : "Pix") : null;
  const referencia = tipo === "Mensalidade"
    ? mesValido(b.referencia) || (vencimento || pagoEm || hojeLocal()).slice(0, 7)
    : tipo === "Pagamento semanal" ? (vencimento || pagoEm || hojeLocal()) : null;
  return { clienteId, nome, tipo, descricao: texto(b.descricao, 200), valor, desconto, vencimento, pago, pagoEm, forma, referencia, obs: texto(b.obs, 500) };
}

function hojeLocal() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: FUSO }).format(new Date());
}

// ===== API do Financeiro =====
const api = express.Router();
api.use(exigeSenha);

// Dados usados no recibo e no aviso de cobrança (chave Pix, nome, cidade, CPF/CNPJ)
const CONFIG_CAMPOS = ["pix_chave", "pix_nome", "pix_cidade", "documento", "emissor_nome", "assinatura"];
async function lerConfig() {
  const r = await pool.query("SELECT chave, valor FROM fin_config WHERE chave = ANY($1)", [CONFIG_CAMPOS]);
  const cfg = { pix_chave: "", pix_nome: "Thaylon Gabriel", pix_cidade: "Imperatriz", documento: "", emissor_nome: "Thaylon Gabriel" };
  r.rows.forEach((l) => { cfg[l.chave] = l.valor || ""; });
  return cfg;
}

api.get("/ping", async (req, res) => {
  try {
    res.json({ ok: true, tipos: TIPOS, formas: FORMAS, hoje: hojeLocal(), config: await lerConfig() });
  } catch (e) { falha(res, e); }
});

api.put("/config", async (req, res) => {
  try {
    for (const campo of CONFIG_CAMPOS) {
      if (req.body?.[campo] === undefined) continue;
      let valor;
      if (campo === "assinatura") {
        // Imagem PNG da assinatura (em texto base64) ou vazio para apagar
        valor = String(req.body.assinatura || "");
        if (valor && (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(valor) || valor.length > 250000))
          return res.status(400).json({ erro: "Imagem da assinatura inválida ou muito grande." });
      } else valor = texto(req.body[campo], 120);
      await pool.query(
        "INSERT INTO fin_config (chave, valor) VALUES ($1, $2) ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor",
        [campo, valor]);
    }
    res.json(await lerConfig());
  } catch (e) { falha(res, e); }
});

api.get("/clientes", async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT c.*,
        COALESCE((SELECT SUM(valor) FROM fin_pagamentos p WHERE p.cliente_id = c.id AND p.pago), 0) AS total_pago,
        COALESCE((SELECT SUM(valor) FROM fin_pagamentos p WHERE p.cliente_id = c.id AND NOT p.pago), 0) AS total_aberto
      FROM fin_clientes c ORDER BY c.ativo DESC, lower(c.nome)`);
    res.json(r.rows);
  } catch (e) { falha(res, e); }
});

api.post("/clientes", async (req, res) => {
  try {
    const v = lerCliente(req.body || {});
    const r = await pool.query(
      `INSERT INTO fin_clientes (nome, whatsapp, servico, mensalidade, dia_vencimento, ativo, obs, periodicidade, dia_semana, data_inicio, data_fim, recessos)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`, v);
    res.json(r.rows[0]);
  } catch (e) { falha(res, e); }
});

api.put("/clientes/:id", async (req, res) => {
  try {
    const v = lerCliente(req.body || {});
    const r = await pool.query(
      `UPDATE fin_clientes SET nome=$1, whatsapp=$2, servico=$3, mensalidade=$4, dia_vencimento=$5, ativo=$6, obs=$7,
       periodicidade=$8, dia_semana=$9, data_inicio=$10, data_fim=$11, recessos=$12 WHERE id=$13 RETURNING *`, [...v, parseInt(req.params.id, 10)]);
    const c = r.rows[0];
    if (!c) return res.status(404).json({ erro: "Cliente não encontrado" });
    await pool.query("UPDATE fin_pagamentos SET cliente_nome = $1 WHERE cliente_id = $2", [v[0], c.id]);
    // Apaga cobranças automáticas EM ABERTO fora do período do cliente:
    // antes de começar, depois de parar ou dentro de um recesso (as pagas nunca são apagadas)
    const abertas = await pool.query(
      `SELECT id, vencimento FROM fin_pagamentos WHERE cliente_id = $1 AND NOT pago
         AND tipo IN ('Mensalidade', 'Pagamento semanal') AND vencimento IS NOT NULL`, [c.id]);
    const apagar = abertas.rows.filter((p) => !cobravel(c, p.vencimento)).map((p) => p.id);
    if (apagar.length) await pool.query("DELETE FROM fin_pagamentos WHERE id = ANY($1::int[])", [apagar]);
    res.json({ ...c, removidas: apagar.length });
  } catch (e) { falha(res, e); }
});

api.delete("/clientes/:id", async (req, res) => {
  try {
    await pool.query("DELETE FROM fin_clientes WHERE id = $1", [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (e) { falha(res, e); }
});

api.get("/pagamentos", async (req, res) => {
  try {
    const mes = mesValido(req.query.mes) || hojeLocal().slice(0, 7);
    const r = await pool.query(`
      SELECT * FROM fin_pagamentos
      WHERE to_char(COALESCE(vencimento, pago_em, (criado_em AT TIME ZONE '${FUSO}')::date), 'YYYY-MM') = $1
         OR (pago AND to_char(pago_em, 'YYYY-MM') = $1)
      ORDER BY pago, COALESCE(vencimento, pago_em), id`, [mes]);
    res.json(r.rows);
  } catch (e) { falha(res, e); }
});

api.get("/atrasados", async (req, res) => {
  try {
    const r = await pool.query(
      "SELECT * FROM fin_pagamentos WHERE NOT pago AND vencimento < $1 ORDER BY vencimento", [hojeLocal()]);
    res.json(r.rows);
  } catch (e) { falha(res, e); }
});

api.get("/resumo", async (req, res) => {
  try {
    const mes = mesValido(req.query.mes) || hojeLocal().slice(0, 7);
    const hoje = hojeLocal();
    const r = await pool.query(`
      SELECT
        COALESCE(SUM(valor) FILTER (WHERE pago AND to_char(pago_em,'YYYY-MM') = $1), 0) AS recebido,
        COALESCE(SUM(valor) FILTER (WHERE NOT pago AND to_char(vencimento,'YYYY-MM') = $1), 0) AS a_receber,
        COALESCE(SUM(valor) FILTER (WHERE NOT pago AND vencimento < $2), 0) AS atrasado,
        COUNT(*) FILTER (WHERE NOT pago AND vencimento < $2) AS qtd_atrasados
      FROM fin_pagamentos`, [mes, hoje]);
    const rec = await pool.query("SELECT COALESCE(SUM(CASE WHEN periodicidade = 'semanal' THEN mensalidade * 52 / 12 ELSE mensalidade END),0) AS total, COUNT(*) FILTER (WHERE mensalidade > 0) AS qtd FROM fin_clientes WHERE ativo AND (data_fim IS NULL OR data_fim >= $1)", [hoje]);
    const ano = await pool.query(`
      SELECT to_char(pago_em,'MM') AS m, SUM(valor) AS total FROM fin_pagamentos
      WHERE pago AND to_char(pago_em,'YYYY') = $1 GROUP BY 1 ORDER BY 1`, [mes.slice(0, 4)]);
    res.json({ ...r.rows[0], qtd_atrasados: Number(r.rows[0].qtd_atrasados), recorrente: rec.rows[0].total, qtd_recorrente: Number(rec.rows[0].qtd), ano: ano.rows });
  } catch (e) { falha(res, e); }
});

api.post("/pagamentos", async (req, res) => {
  try {
    const p = await lerPagamento(req.body || {});
    const r = await pool.query(
      `INSERT INTO fin_pagamentos (cliente_id, cliente_nome, tipo, descricao, valor, vencimento, pago, pago_em, forma, referencia, obs, desconto)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [p.clienteId, p.nome, p.tipo, p.descricao, p.valor, p.vencimento, p.pago, p.pagoEm, p.forma, p.referencia, p.obs, p.desconto]);
    res.json(r.rows[0]);
  } catch (e) {
    if (e.code === "23505") return res.status(400).json({ erro: "Esse cliente já tem essa cobrança lançada (mesmo mês ou mesma semana)." });
    falha(res, e);
  }
});

api.put("/pagamentos/:id", async (req, res) => {
  try {
    const p = await lerPagamento(req.body || {});
    const r = await pool.query(
      `UPDATE fin_pagamentos SET cliente_id=$1, cliente_nome=$2, tipo=$3, descricao=$4, valor=$5, vencimento=$6,
         pago=$7, pago_em=$8, forma=$9, referencia=$10, obs=$11, desconto=$12 WHERE id=$13 RETURNING *`,
      [p.clienteId, p.nome, p.tipo, p.descricao, p.valor, p.vencimento, p.pago, p.pagoEm, p.forma, p.referencia, p.obs, p.desconto, parseInt(req.params.id, 10)]);
    if (!r.rows[0]) return res.status(404).json({ erro: "Pagamento não encontrado" });
    res.json(r.rows[0]);
  } catch (e) {
    if (e.code === "23505") return res.status(400).json({ erro: "Esse cliente já tem essa cobrança lançada (mesmo mês ou mesma semana)." });
    falha(res, e);
  }
});

api.post("/pagamentos/:id/pagar", async (req, res) => {
  try {
    const forma = FORMAS.includes(req.body?.forma) ? req.body.forma : "Pix";
    const quando = data(req.body?.pago_em) || hojeLocal();
    const id = parseInt(req.params.id, 10);
    const atual = await pool.query("SELECT valor, desconto FROM fin_pagamentos WHERE id = $1", [id]);
    if (!atual.rows[0]) return res.status(404).json({ erro: "Pagamento não encontrado" });
    // desconto dado na hora do pagamento (em R$); sem informar, mantém o que já tinha
    const cheio = atual.rows[0].valor + atual.rows[0].desconto;
    const desconto = req.body?.desconto === undefined ? atual.rows[0].desconto : dinheiro(req.body.desconto);
    if (desconto > cheio) throw erroCliente("O desconto não pode ser maior que o valor.");
    const r = await pool.query(
      "UPDATE fin_pagamentos SET pago = true, pago_em = $1, forma = $2, desconto = $3, valor = $4 WHERE id = $5 RETURNING *",
      [quando, forma, desconto, Math.round((cheio - desconto) * 100) / 100, id]);
    res.json(r.rows[0]);
  } catch (e) { falha(res, e); }
});

api.delete("/pagamentos/:id", async (req, res) => {
  try {
    await pool.query("DELETE FROM fin_pagamentos WHERE id = $1", [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (e) { falha(res, e); }
});

// Cria as mensalidades do mês (pendentes) para os clientes ativos que pagam mensalidade.
api.post("/gerar-mensalidades", async (req, res) => {
  try {
    const mes = mesValido(req.body?.mes);
    if (!mes) throw erroCliente("Mês inválido.");
    const [ano, m] = mes.split("-").map(Number);
    const ultimoDia = new Date(ano, m, 0).getDate();
    const cli = await pool.query("SELECT * FROM fin_clientes WHERE ativo AND mensalidade > 0");
    let criadas = 0;
    const inserir = async (c, tipo, venc, ref) => {
      if (!cobravel(c, venc)) return; // antes de começar, depois de parar ou em recesso
      const r = await pool.query(
        `INSERT INTO fin_pagamentos (cliente_id, cliente_nome, tipo, descricao, valor, vencimento, referencia)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
        [c.id, c.nome, tipo, c.servico || "", c.mensalidade, venc, ref]);
      criadas += r.rowCount;
    };
    for (const c of cli.rows) {
      if (c.periodicidade === "semanal") {
        // uma cobrança em cada semana do mês, no dia da semana escolhido
        const ds = c.dia_semana ?? 5;
        for (let d = 1; d <= ultimoDia; d++) {
          if (new Date(ano, m - 1, d).getDay() !== ds) continue;
          const venc = `${mes}-${String(d).padStart(2, "0")}`;
          await inserir(c, "Pagamento semanal", venc, venc);
        }
      } else {
        const dia = Math.min(c.dia_vencimento || 10, ultimoDia);
        await inserir(c, "Mensalidade", `${mes}-${String(dia).padStart(2, "0")}`, mes);
      }
    }
    res.json({ criadas });
  } catch (e) { falha(res, e); }
});

app.use("/api/financeiro", api);

// Qualquer outro endereço volta para a página inicial (não expõe arquivos do servidor)
app.use((req, res) => res.redirect("/"));

const PORTA = process.env.PORT || 8080;
prepararBanco()
  .catch((e) => console.error("Erro ao preparar o banco:", e.message))
  .finally(() => app.listen(PORTA, () => console.log("Site da KYVON no ar na porta " + PORTA)));
