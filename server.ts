import express from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import mammoth from "mammoth";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import * as pdf from "pdf-parse";
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { requireAdministrator, createAdminSession, createApiLimiter, apiErrorHandler } from './serverSecurity.ts';
import { parseRawTextToSurveyVerbatim } from './src/utils/surveyParser.ts';
import { validSurveyDraft, validTranslationRequest } from './src/utils/apiValidation.ts';
import { translationCoverage } from './src/utils/surveyValidation.ts';
import { NEW_FIREBASE_ENV, selectNewFirebaseEnv } from './src/newFirebaseConfig.ts';

// Ensure environment variables are loaded in local developer environment
dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3000);
// Authentication belongs exclusively to the new project; no fallback to historical credentials.
const clientProjectId = selectNewFirebaseEnv(process.env).VITE_NEW_FIREBASE_PROJECT_ID?.trim();
const projectId = process.env.FIREBASE_PROJECT_ID?.trim() || clientProjectId;
const adminApp = projectId && projectId === clientProjectId && projectId !== 'chromatic-pride-0ttsj'
  ? getApps().find(app => app.name === 'survey-auth') || initializeApp({ projectId }, 'survey-auth') : null;
const adminOnly = requireAdministrator(async token => {
  if (!adminApp) throw new Error('New administrator project is not configured');
  const claims = await getAuth(adminApp).verifyIdToken(token);
  return { admin: claims.admin };
});
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // AI Studio embeds previews from a different origin. SAMEORIGIN blocks that integration.
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://aistudio.google.com https://*.ai.studio");
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use(['/api/parse-survey', '/api/translate-survey'], createApiLimiter());
app.use('/api/parse-survey', adminOnly);

// Body parser middlewares
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: true, limit: "256kb" }));

// Configure Multer to intercept files in memory
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
});

// Lazy-loaded Gemini AI helper so server doesn't crash on boot if environment variables aren't set
let aiClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY environment variable is not defined in this app.");
    }
    aiClient = new GoogleGenAI({ apiKey });
  }
  return aiClient;
}

/**
 * Retries raw model.generateContent calls with exponential backoff on transient errors (e.g. 503, 429)
 */
async function generateContentWithRetry(
  ai: GoogleGenAI,
  options: { model: string; contents: string; [key: string]: any },
  maxRetries = 4
): Promise<any> {
  let attempt = 0;
  let delay = 1000;

  while (true) {
    try {
      return await ai.models.generateContent(options);
    } catch (error: any) {
      attempt++;
      const errMessage = error instanceof Error ? error.message : String(error);
      const isTransient =
        errMessage.includes("503") ||
        errMessage.includes("UNAVAILABLE") ||
        errMessage.includes("high demand") ||
        errMessage.includes("temporary") ||
        errMessage.includes("429") ||
        errMessage.includes("RESOURCE_EXHAUSTED") ||
        (error?.status && [429, 503].includes(error.status));

      if (isTransient && attempt < maxRetries) {
        // Fallback option to extremely stable gemini-2.5-flash if 3.5-flash fails
        if (options.model === "gemini-3.5-flash") {
          console.warn(`Transient Gemini API 503 on gemini-3.5-flash. Switching to gemini-2.5-flash for safety.`);
          options.model = "gemini-2.5-flash";
        }
        console.warn(`Transient Gemini API error on attempt ${attempt}/${maxRetries}. Retrying in ${delay}ms... Error:`, errMessage);
        await new Promise(resolve => setTimeout(resolve, delay));
        delay *= 2; // exponential backoff
      } else {
        throw error;
      }
    }
  }
}

/**
 * Returns a human-friendly Spanish message for Gemini API failures
 */
function getFriendlyAIErrorMessage(error: any): string {
  const errStr = error instanceof Error ? error.message : String(error);
  if (
    errStr.includes("503") ||
    errStr.includes("UNAVAILABLE") ||
    errStr.includes("high demand") ||
    errStr.includes("temporary")
  ) {
    return "El servidor de Inteligencia Artificial (Gemini) está experimentando una demanda extremadamente alta en este momento (Error 503). Por favor, intenta de nuevo en unos segundos. Por lo general, el servicio se restablece de inmediato.";
  }
  if (
    errStr.includes("429") ||
    errStr.includes("RESOURCE_EXHAUSTED") ||
    errStr.includes("quota")
  ) {
    return "Se ha superado temporalmente el límite de consultas permitidas a la IA (Error 429). Por favor, intenta de nuevo en unos momentos.";
  }
  return "No se pudo completar la operación. Reintenta más tarde.";
}

// -------------------------------------------------------------------------
// SERVER API ROUTES
// -------------------------------------------------------------------------

// Healthcheck route
app.get("/api/health", (req, res) => {
  res.json({ status: "healthy", timestamp: new Date().toISOString() });
});

// Endpoint: Parse PDF/Word files to structured survey JSON
app.post("/api/parse-survey", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: "No se proporcionó ningún archivo." });
      return;
    }

    let extractedText = "";
    const mimetype = req.file.mimetype;
    const filename = req.file.originalname;

    if (mimetype === "application/pdf") {
      try {
        const parser = new pdf.PDFParse({ data: req.file.buffer });
        try { extractedText = (await parser.getText()).text; }
        finally { await parser.destroy(); }
      } catch (pdfErr: any) {
        throw new Error(`Error al procesar el archivo PDF: ${pdfErr.message}`);
      }
    } else if (
      mimetype === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
      filename.endsWith(".docx")
    ) {
      try {
        const parsedDoc = await mammoth.extractRawText({ buffer: req.file.buffer });
        extractedText = parsedDoc.value;
      } catch (docErr: any) {
        throw new Error(`Error al procesar el archivo de Word (.docx): ${docErr.message}`);
      }
    } else {
      if (!filename.toLowerCase().endsWith('.txt')) {
        res.status(400).json({ error: 'Solo se admiten PDF, DOCX o TXT.' }); return;
      }
      extractedText = req.file.buffer.toString("utf8");
    }

    if (!extractedText || extractedText.trim().length === 0) {
      res.status(400).json({ error: "No se pudo extraer texto del archivo o el documento está vacío." });
      return;
    }

    if (extractedText.length > 200_000) {
      res.status(413).json({ error: 'El documento contiene demasiado texto. Divídelo antes de importarlo.' }); return;
    }
    const useAI = req.body.useAI !== "false" && req.query.useAI !== "false";

    if (!useAI) {
      console.log(`Bypassing Gemini AI parsing as requested. Extracting text verbatim for: ${filename}`);
      const parsedSurvey = parseRawTextToSurveyVerbatim(extractedText, filename);
      res.json({ success: true, survey: parsedSurvey, warnings: parsedSurvey.warnings });
      return;
    }

    // Call Gemini to convert this raw text to clean structured JSON survey
    const ai = getGeminiClient();
    const prompt = `
Eres un especialista en encuestas e investigación de mercado. Analiza el siguiente texto extraído de un documento de encuesta y estructúralo en una encuesta formal y limpia en formato JSON estricto.

CRITICAL: NO alteres, simplifiques ni modifiques de ninguna forma el texto o vocabulario de las preguntas. Tu objetivo es mapear el contenido EXACTAMENTE AL PIE DE LA LETRA (literal/verbatim) tal cual está escrito en el documento de Word. Copia textualmente cada pregunta y sus opciones de respuesta correspondientes. No omitas ninguna pregunta.

Reglas de salida:
1. Debes retornar ÚNICAMENTE el código JSON. No incluyas comentarios, bloques explicativos ni formateo de markdown que no sea el JSON crudo o un bloque de código JSON \`\`\`json.
2. La estructura del JSON final debe ser obligatoriamente esta:
{
  "title": "Un título sugerido o extraído para la encuesta",
  "description": "Una breve descripción del propósito de la encuesta o instrucciones",
  "questions": [
    {
      "id": "un_id_único_corto_como_q1_q2_q3_o_un_uuid_generado_azarosamente",
      "text": "La pregunta de la encuesta formulada de manera clara",
      "type": "text" | "rating" | "multiple_choice" | "boolean" | "single_choice",
      "options": ["Opción A", "Opción B", "etc"], // Solo incluye la propiedad options si el tipo es multiple_choice o single_choice
      "required": true
    }
  ]
}

3. Regla de "type":
- "text": Para respuestas libres escritas.
- "rating": Para preguntas de escala numérica (del 1 al 5 o del 1 al 10).
- "multiple_choice": Para preguntas con varias opciones donde pueden seleccionar varias.
- "single_choice": Para preguntas con múltiples opciones donde solo se selecciona una.
- "boolean": Para preguntas Sí/No o Verdadero/Falso.

Texto del documento:
---
${extractedText}
---
`;

    const response = await generateContentWithRetry(ai, {
      model: "gemini-3.5-flash",
      contents: prompt,
    });

    let resultText = response.text || "";

    // Clean up codeblock if Gemini returns it decorated
    if (resultText.includes("```json")) {
      resultText = resultText.substring(resultText.indexOf("```json") + 7);
      resultText = resultText.substring(0, resultText.lastIndexOf("```"));
    } else if (resultText.includes("```")) {
      resultText = resultText.substring(resultText.indexOf("```") + 3);
      resultText = resultText.substring(0, resultText.lastIndexOf("```"));
    }

    try {
      const parsedSurvey = JSON.parse(resultText.trim());
      if (!validSurveyDraft(parsedSurvey)) throw new Error('Invalid survey schema');
      res.json({ success: true, survey: parsedSurvey });
    } catch (jsonErr) {
      console.error("La IA devolvió un formato de encuesta inválido.");
      res.status(500).json({
        error: "La IA no pudo estructurar el contenido en un formato JSON válido.",
        // Raw AI content is not included in public error responses.
      });
    }
  } catch (err: any) {
    console.error("File parsing error:", err);
    res.status(500).json({ error: getFriendlyAIErrorMessage(err) });
  }
});

// Endpoint: Translate survey content into a selected language using Gemini
app.post("/api/translate-survey", async (req, res) => {
  try {
    const { survey, targetLanguageCode, targetLanguageName } = req.body;
    if (!validTranslationRequest(survey, targetLanguageCode, targetLanguageName)) {
      res.status(400).json({ error: "Faltan parámetros de encuesta o idioma para traducir." });
      return;
    }

    const ai = getGeminiClient();
    const prompt = `
Eres un traductor profesional nativo. Traduce los siguientes contenidos de encuesta de forma natural y adaptada al idioma: "${targetLanguageName}" (Código de idioma: "${targetLanguageCode}").

La entrada contiene un título, una descripción y un conjunto de preguntas con opciones.
Debes mantener exactamente los mismos IDs correspondientes de cada pregunta para asegurar la consistencia.

Reglas de salida:
1. Retorna ÚNICAMENTE un formato JSON válido. No agregues explicaciones externas ni notas.
2. El JSON resultante de la traducción debe tener la siguiente estructura exacta:
{
  "title": "Título traducido",
  "description": "Descripción traducida",
  "questions": {
    "question_id_1": {
      "text": "Pregunta traducida",
      "options": ["Opción 1 traducida", "Opción 2 traducida", "etc"] // SOLO si la pregunta cuenta con opciones en el original
    },
    "question_id_2": {
      "text": "Otra pregunta traducida"
    }
  }
}

Encuesta original a traducir:
{
  "title": "${survey.title}",
  "description": "${survey.description}",
  "questions": ${JSON.stringify(survey.questions)}
}
`;

    const response = await generateContentWithRetry(ai, {
      model: "gemini-3.5-flash",
      contents: prompt,
    });

    let resultText = response.text || "";

    if (resultText.includes("```json")) {
      resultText = resultText.substring(resultText.indexOf("```json") + 7);
      resultText = resultText.substring(0, resultText.lastIndexOf("```"));
    } else if (resultText.includes("```")) {
      resultText = resultText.substring(resultText.indexOf("```") + 3);
      resultText = resultText.substring(0, resultText.lastIndexOf("```"));
    }

    try {
      const parsedTranslation = JSON.parse(resultText.trim());
      if (!translationCoverage(survey, parsedTranslation).complete ||
          typeof parsedTranslation.title !== 'string' || !parsedTranslation.title.trim() ||
          typeof parsedTranslation.description !== 'string') throw new Error('Incomplete translation');
      res.json({ success: true, translation: parsedTranslation });
    } catch (jsonErr) {
      console.error("La IA devolvió un formato de traducción inválido.");
      res.status(500).json({
        error: "La IA no pudo formatear la traducción como un JSON válido.",
        // Raw AI content is not included in public error responses.
      });
    }
  } catch (err: any) {
    console.error("Translation error:", err);
    res.status(500).json({ error: getFriendlyAIErrorMessage(err) });
  }
});

app.post('/api/admin-session', createApiLimiter(10, 60_000), createAdminSession(async email => {
  if (adminApp) {
    try {
      const auth = getAuth(adminApp);
      const user = await auth.getUserByEmail(email);
      if (user.disabled || user.customClaims?.admin !== true) return null;
      return await auth.createCustomToken(user.uid);
    } catch (error) {
      const code = (error as { code?: string })?.code ?? 'unavailable';
      console.warn('Admin custom token unavailable in this environment, checking configured credentials:', code);
    }
  }

  const password = process.env.ADMIN_FIREBASE_PASSWORD?.trim();
  const apiKey = selectNewFirebaseEnv(process.env).VITE_NEW_FIREBASE_API_KEY?.trim();
  if (!password || !apiKey) {
    throw new Error('Administrator Firebase password is not configured');
  }

  const verifyRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    }
  );
  const verifyData = await verifyRes.json().catch(() => ({})) as { idToken?: string; error?: { message?: string } };
  if (!verifyRes.ok || typeof verifyData.idToken !== 'string') {
    throw new Error(verifyData.error?.message || 'Firebase credential verification failed');
  }
  const tokenParts = verifyData.idToken.split('.');
  const claims = tokenParts[1] ? JSON.parse(Buffer.from(tokenParts[1], 'base64url').toString('utf8')) : {};
  if (claims.admin !== true) return null;
  return { email, password };
}, { accessKey: process.env.ADMIN_ACCESS_KEY, email: process.env.ADMIN_FIREBASE_EMAIL }));

// Health check endpoints for Cloud Run / AI Studio deploy probes
app.get(['/health', '/_health', '/api/health'], (_req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime() });
});

// -------------------------------------------------------------------------
// VITE OR STATIC FRONTEND SERVING
// -------------------------------------------------------------------------
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'La función solicitada no existe.' });
});
app.use(apiErrorHandler);


type SurveyPreview = { title: string; description: string };
const PREVIEW_DATABASES = [
  { project: NEW_FIREBASE_ENV.VITE_NEW_FIREBASE_PROJECT_ID, database: NEW_FIREBASE_ENV.VITE_NEW_FIREBASE_DATABASE_ID, apiKey: NEW_FIREBASE_ENV.VITE_NEW_FIREBASE_API_KEY },
  { project: "chromatic-pride-0ttsj", database: "ai-studio-f947253c-4469-4545-9268-02ec4d0ccde0", apiKey: "AIzaSyCgxfayQSG0StnO4MDsP_N2VqF9SHZmAuo" }
];

function firestoreString(value: any): string {
  return typeof value?.stringValue === "string" ? value.stringValue : "";
}

function translatedField(fields: any, fieldName: "title" | "description"): string {
  const translations = fields?.translations?.mapValue?.fields || {};
  const spanish = translations.es?.mapValue?.fields || {};
  return firestoreString(spanish[fieldName]) || firestoreString(fields?.[fieldName]);
}

async function loadSurveyPreview(surveyId: string): Promise<SurveyPreview | null> {
  for (const database of PREVIEW_DATABASES) {
    const url = new URL(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(database.project)}/databases/${encodeURIComponent(database.database)}/documents/surveys/${encodeURIComponent(surveyId)}`
    );
    url.searchParams.set("key", database.apiKey);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) continue;
      const document = await response.json() as { fields?: Record<string, any> };
      const fields = document.fields || {};
      const title = translatedField(fields, "title").trim();
      if (!title) continue;
      return {
        title: title.toLocaleUpperCase("es"),
        description: translatedField(fields, "description").trim()
      };
    } catch {
      // Preview metadata is best-effort; the form remains available if a database is offline.
    } finally {
      clearTimeout(timeout);
    }
  }
  return null;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character] || character);
}

function replaceMeta(html: string, attribute: "name" | "property", key: string, value: string): string {
  const tagPattern = new RegExp(`<meta\\s+${attribute}=["']${key}["']\\s+content=["'][^"']*["'][^>]*>`, "i");
  return html.replace(tagPattern, `<meta ${attribute}="${key}" content="${escapeHtml(value)}" />`);
}

// Link unfurlers (WhatsApp, Facebook, etc.) read metadata from the first HTML response,
// before the React app runs. Resolve the survey ID on the server so each shared link has
// its own title and description. This endpoint only reads survey definitions.
app.get("/", async (req, res, next) => {
  const rawId = req.query.surveyId || req.query.id;
  if (typeof rawId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(rawId)) return next();

  const candidates = [
    path.join(process.cwd(), "dist", "index.html"),
    path.join(process.cwd(), "dist", "client", "index.html"),
    path.join(process.cwd(), "index.html")
  ];
  let html: string | null = null;
  for (const candidate of candidates) {
    try { html = await fs.promises.readFile(candidate, "utf8"); break; } catch { /* Try the next build location. */ }
  }
  if (!html) return next();

  const survey = await loadSurveyPreview(rawId);
  const title = survey?.title || "ENCUESTAS MULTILINGÜES";
  const description = survey?.description || "Encuestas multilingües para recopilar respuestas de forma segura.";
  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`);
  html = replaceMeta(html, "name", "description", description);
  html = replaceMeta(html, "property", "og:title", title);
  html = replaceMeta(html, "property", "og:description", description);
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(html);
});

async function startServer() {
  const isDev = process.env.npm_lifecycle_event === "dev" || process.argv.includes("--dev");
  const hasDist = fs.existsSync(path.join(process.cwd(), "dist", "index.html")) ||
                  fs.existsSync(path.join(process.cwd(), "dist", "client", "index.html"));
  const isProduction = !isDev && (process.env.NODE_ENV === "production" || process.env.npm_lifecycle_event === "start" || hasDist);

  if (!isProduction) {
    // Development mode: mount Vite dev middleware
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Production mode: serve built client assets from /dist or /dist/client
    const clientPath = path.join(process.cwd(), "dist", "client");
    const standardDistPath = path.join(process.cwd(), "dist");
    const distPath = fs.existsSync(path.join(standardDistPath, "index.html"))
      ? standardDistPath
      : fs.existsSync(path.join(clientPath, "index.html"))
        ? clientPath
        : standardDistPath;

    if (!fs.existsSync(path.join(distPath, "index.html"))) {
      throw new Error('Falta la interfaz compilada. Ejecuta npm run build antes de npm start.');
    }

    app.use((req, res, next) => {
      if (/\.(?:cjs|map)$/.test(req.path)) { res.sendStatus(404); return; }
      next();
    });
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Bind to 0.0.0.0 and port as required by Cloud Run or dev environment
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server is running on http://0.0.0.0:${PORT} [NODE_ENV=${process.env.NODE_ENV || "development"}]`);
  });
}

startServer().catch(error => {
  console.error('No se pudo iniciar el servidor:', error instanceof Error ? error.message : 'Error de arranque');
  process.exitCode = 1;
});
