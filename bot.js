// bot_rag.js
import makeWASocket, { useMultiFileAuthState } from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import { GoogleGenerativeAI } from "@google/generative-ai";
import * as dotenv from "dotenv";
import fs from "fs";
import path from "path";
import fse from "fs-extra";
import { Document } from "langchain/document";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { MemoryVectorStore } from "langchain/vectorstores/memory";

dotenv.config();

// ---------- Config ----------
const APP_NAME = process.env.APP_NAME || "Ingelco";
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const MODELO_GEMINI = process.env.MODELO_GEMINI || "gemini-1.5-flash-latest";
const DOCS_DIR = path.resolve(`./${APP_NAME}/docs`);
const INSTRUCCIONES_DIR = path.resolve(`./${APP_NAME}/instrucciones`);

// Crear carpetas si no existen
fse.ensureDirSync(DOCS_DIR);
fse.ensureDirSync(INSTRUCCIONES_DIR);

// ---------- Helpers ----------
function limpiarTexto(txt = "") {
  return txt.replace(/[*#_`]+/g, "").replace(/\n+/g, " ").trim();
}

function cargarInstrucciones(dirPath) {
  let out = [];
  if (!fs.existsSync(dirPath)) return "";
  const files = fs.readdirSync(dirPath).filter(f => f.endsWith(".txt"));
  for (const f of files) {
    const contenido = fs.readFileSync(path.join(dirPath, f), "utf8");
    if (contenido && contenido.trim()) out.push(contenido.trim());
  }
  return out.join("\n\n");
}

async function cargarDocsComoDocuments(dirPath) {
  const docs = [];
  if (!fs.existsSync(dirPath)) return docs;
  const files = fs.readdirSync(dirPath).filter(f => f.endsWith(".txt"));
  for (const f of files) {
    const texto = fs.readFileSync(path.join(dirPath, f), "utf8").trim();
    if (texto) docs.push(new Document({ pageContent: texto, metadata: { id: path.parse(f).name } }));
  }
  return docs;
}

// ---------- Inicializar Gemini ----------
if (!GEMINI_KEY) {
  console.error("❌ Falta GEMINI_API_KEY en .env");
  process.exit(1);
}

const genAI = new GoogleGenerativeAI(GEMINI_KEY);
const model = genAI.getGenerativeModel({ model: MODELO_GEMINI });

// ---------- Vector store ----------
let vectorStore = null;
let INSTRUCCIONES = cargarInstrucciones(INSTRUCCIONES_DIR);

async function construirVectorStore() {
  console.log("📚 Construyendo vector store desde archivos...");
  const docs = await cargarDocsComoDocuments(DOCS_DIR);
  const embeddings = new GoogleGenerativeAIEmbeddings({ apiKey: GEMINI_KEY });
  vectorStore = await MemoryVectorStore.fromDocuments(docs, embeddings);
  console.log(`✅ Vector store cargado con ${docs.length} documentos.`);
}

// Construir al inicio
await construirVectorStore();

// ---------- Inicializa WhatsApp ----------
const { state, saveCreds } = await useMultiFileAuthState("session");
const sock = makeWASocket({ auth: state });

sock.ev.on("creds.update", saveCreds);

// ✅ Muestra el QR actualizado en consola
sock.ev.on("connection.update", (update) => {
  const { qr, connection } = update;

  if (qr) {
    console.log("🔑 Escanea este código QR para conectar WhatsApp:");
    qrcode.generate(qr, { small: true });
  }

  if (connection === "open") console.log("✅ Conectado correctamente a WhatsApp");
  if (connection === "close") console.log("❌ Conexión cerrada, intentando reconectar...");
});

console.log("🤖 Esperando conexión con WhatsApp...");

// ---------- Manejo de mensajes ----------
sock.ev.on("messages.upsert", async (mUp) => {
  try {
    const m = mUp.messages?.[0];
    if (!m) return;
    if (m.key?.fromMe) return;

    const texto = m.message?.conversation || 
                  m.message?.extendedTextMessage?.text || 
                  m.message?.imageMessage?.caption || "";
    if (!texto) return;

    const textoLimpio = texto.trim();
    const jid = m.key.remoteJid;

    console.log("📩 Mensaje de", jid, ":", textoLimpio);

    // --- Comandos ---
    if (textoLimpio === "!help" || textoLimpio === "!ayuda") {
      await sock.sendMessage(jid, {
        text: `🤖 Comandos disponibles:
!help / !ayuda - Mostrar esta ayuda
!recargar - Recargar documentos e instrucciones
!docs - Mostrar cuántos documentos hay cargados
Escribe cualquier pregunta para recibir respuesta contextualizada.`,
      });
      return;
    }

    if (textoLimpio === "!recargar") {
      INSTRUCCIONES = cargarInstrucciones(INSTRUCCIONES_DIR);
      await construirVectorStore();
      await sock.sendMessage(jid, { text: "🔄 Datos recargados correctamente." });
      return;
    }

    if (textoLimpio === "!docs") {
      const n = fs.existsSync(DOCS_DIR)
        ? fs.readdirSync(DOCS_DIR).filter(f => f.endsWith(".txt")).length
        : 0;
      await sock.sendMessage(jid, { text: `📚 Documentos cargados: ${n}` });
      return;
    }

    // --- Flujo RAG ---
    let contexto = "";
    if (vectorStore) {
      const results = await vectorStore.similaritySearch(textoLimpio, 3);
      if (results.length > 0) contexto = results.map(r => r.pageContent).join("\n\n");
    }

    const instruccionesSistema = INSTRUCCIONES ||
      `Eres el asistente de ${APP_NAME}. Responde en español y de forma clara.`;
    const prompt = `
Instrucciones:
${instruccionesSistema}

Contexto:
${contexto || "Sin contexto relevante."}

Pregunta:
${textoLimpio}

Respuesta:
`;

    const result = await model.generateContent(prompt);
    const respuesta = limpiarTexto(result.response.text());

    await sock.sendMessage(jid, { text: respuesta });
    console.log("✅ Respuesta enviada a", jid);
  } catch (err) {
    console.error("❌ Error:", err);
    const jid = mUp.messages?.[0]?.key?.remoteJid;
    if (jid) await sock.sendMessage(jid, { text: "❌ Error procesando tu mensaje." });
  }
});
