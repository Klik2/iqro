import type { ServerResponse } from 'node:http';
import { GoogleGenAI, Modality, ThinkingLevel, Type } from '@google/genai';
import type { Content } from '@google/genai';
import { readJsonBody, sendJson, type ServerlessRequest } from '../pi/_shared';

function getGeminiApiKey(): string | undefined {
  return process.env.GEMINI_API_KEY?.trim() || process.env.API_KEY?.trim() || undefined;
}

function getAiClient(v1beta = false): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw Object.assign(
      new Error('GEMINI_API_KEY is not configured on the server.'),
      { status: 503, code: 'GEMINI_KEY_MISSING' }
    );
  }
  return new GoogleGenAI({
    apiKey,
    ...(v1beta ? { apiVersion: 'v1beta' } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function parseServerlessGeminiError(
  error: unknown,
  fallbackMessage: string,
  isGoogleUser = false
): {
  status: number;
  message: string;
  code?: string;
  isQuotaError: boolean;
  requiresGoogleLogin: boolean;
} {
  const errObj = error as { status?: number; code?: string; message?: string } | null;
  const rawMessage = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
  let parsedStatus =
    errObj?.status && Number.isInteger(errObj.status) ? errObj.status : undefined;
  let parsedCode = typeof errObj?.code === 'string' ? errObj.code : undefined;
  let parsedMessage = rawMessage;

  const firstBrace = rawMessage.indexOf('{');
  const lastBrace = rawMessage.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const json = JSON.parse(rawMessage.slice(firstBrace, lastBrace + 1));
      const inner = json?.error || json;
      if (typeof inner?.code === 'number' && !parsedStatus) {
        parsedStatus = inner.code;
      }
      if (typeof inner?.status === 'string') {
        parsedCode = inner.status;
      }
      if (typeof inner?.message === 'string' && inner.message.trim()) {
        parsedMessage = inner.message.trim();
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  const combined = `${rawMessage}\n${parsedMessage}`;
  const isQuotaError =
    parsedStatus === 429 ||
    parsedCode === 'RESOURCE_EXHAUSTED' ||
    parsedCode === 'QUOTA_EXCEEDED' ||
    parsedCode === 'QUOTA_EXCEEDED_GUEST' ||
    /(?:\b429\b|RESOURCE_EXHAUSTED|exceeded.*quota|rate[-_ ]?limit|QuotaFailure|generativelanguage\.googleapis\.com|check your plan and billing)/i.test(
      combined
    );

  if (isQuotaError) {
    return {
      status: 429,
      code: isGoogleUser ? 'QUOTA_EXCEEDED' : 'QUOTA_EXCEEDED_GUEST',
      message: isGoogleUser
        ? 'AI quota is temporarily busy. Please try again shortly.'
        : 'This feature can only be accessed if logged in using a Google account.',
      isQuotaError: true,
      requiresGoogleLogin: !isGoogleUser,
    };
  }

  const status =
    parsedStatus && parsedStatus >= 400 && parsedStatus < 600 ? parsedStatus : 500;
  return {
    status,
    code: parsedCode,
    message: parsedMessage || fallbackMessage,
    isQuotaError: false,
    requiresGoogleLogin: false,
  };
}

const CHAT_PERSONA_INSTRUCTIONS: Record<string, string> = {
  general:
    "Anda adalah Asisten Qurani IQRO QURAN yang ramah, berwawasan luas tentang Al-Qur'an, Iqro Jilid 1-6, Tajwid, Makhraj huruf, dan doa harian. Berikan jawaban akurat, terstruktur rapi, mudah dipahami pelajar dan guru, serta sertakan contoh tulisan Arab bila relevan.",
  tajwid:
    'Anda adalah Pembimbing Ahli Tajwid & Makharijul Huruf. Jelaskan hukum tajwid (Nun Sukun, Mim Sukun, Mad, Qalqalah, Makhraj Al-Halq/Al-Lisan/Ash-Shafatan/Al-Khayshum/Al-Jauf) dengan contoh huruf Arab, cara pelafalan praktis, dan kesalahan umum yang harus dihindari.',
  iqro:
    'Anda adalah Guru Iqro Sabar & Sistematis (Metode CBSA Jilid 1 sampai 6). Jelaskan langkah membaca langsung tanpa mengeja dengan ketukan pendek/panjang yang jelas dan berikan latihan bertahap bagi pemula maupun anak-anak.',
  tafsir:
    "Anda adalah Penjelas Kandungan Surah & Doa Al-Qur'an yang moderat dan berbasis sumber mu'tabar. Bantu pengguna memahami hikmah ayat, asbabun nuzul singkat, serta adab berdoa secara menyentuh dan membumi.",
};

function getActionParam(req: ServerlessRequest & { query?: Record<string, string | string[]> }): string {
  const qAction = req.query?.action;
  if (typeof qAction === 'string' && qAction) return qAction;
  if (Array.isArray(qAction) && qAction[0]) return qAction[0];
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  return pathname.replace(/^\/api\/gemini\//, '').split('/')[0] || '';
}

export default async function handler(
  req: ServerlessRequest & { query?: Record<string, string | string[]> },
  res: ServerResponse
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const action = getActionParam(req);
  const body = await readJsonBody(req);
  const isGoogleUser =
    Boolean(body?.isGoogleUser) || req.headers['x-iqro-auth-type'] === 'google';

  try {
    if (action === 'chat') {
      const {
        message,
        history = [],
        persona = 'general',
        mode = 'smart',
        language = 'English',
        stream = true,
      } = body;

      if (!message || typeof message !== 'string' || !message.trim()) {
        sendJson(res, 400, { error: "Missing 'message' text." });
        return;
      }

      const ai = getAiClient(false);
      const selectedModel = mode === 'fast' ? 'gemini-3.5-flash-lite' : 'gemini-4-hydrogen';
      const thinkingLevel =
        selectedModel === 'gemini-4-hydrogen'
          ? mode === 'deep'
            ? ThinkingLevel.HIGH
            : ThinkingLevel.LOW
          : undefined;

      const targetLang = String(language || 'English').trim() || 'English';
      const basePersona =
        CHAT_PERSONA_INSTRUCTIONS[String(persona)] || CHAT_PERSONA_INSTRUCTIONS.general;
      const systemInstruction = `${basePersona}\nIMPORTANT: Reply in ${targetLang}. All explanations, headings, bullet points, and guidance must be written naturally in ${targetLang}, while keeping Arabic Qur'an verses and Hijaiyah examples in their original Arabic script.`;

      const formattedHistory: Content[] = Array.isArray(history)
        ? history
            .filter(
              (item: any) =>
                item &&
                (item.role === 'user' || item.role === 'model') &&
                typeof item.text === 'string' &&
                item.text.trim().length > 0
            )
            .slice(-20)
            .map((item: { role: 'user' | 'model'; text: string }) => ({
              role: item.role,
              parts: [{ text: item.text }],
            }))
        : [];

      const runChat = async (
        targetModel: string,
        lvl?: ThinkingLevel,
        switchedToFreeModel = false
      ) => {
        const chat = ai.chats.create({
          model: targetModel,
          history: formattedHistory,
          config: {
            systemInstruction,
            ...(lvl ? { thinkingConfig: { thinkingLevel: lvl } } : {}),
          },
        });
        if (!stream) {
          const response = await chat.sendMessage({ message: message.trim() });
          sendJson(res, 200, {
            text: response.text ?? '',
            model: targetModel,
            switchedToFreeModel,
          });
          return;
        }
        const streamResponse = await chat.sendMessageStream({ message: message.trim() });
        const iterator = streamResponse[Symbol.asyncIterator]();
        const firstStep = await iterator.next();

        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');

        if (switchedToFreeModel) {
          res.write(`data: ${JSON.stringify({ model: targetModel, switchedToFreeModel: true })}\n\n`);
        }
        if (!firstStep.done && firstStep.value?.text) {
          res.write(`data: ${JSON.stringify({ text: firstStep.value.text, model: targetModel })}\n\n`);
        }
        if (!firstStep.done) {
          while (true) {
            const step = await iterator.next();
            if (step.done) break;
            if (step.value?.text) {
              res.write(`data: ${JSON.stringify({ text: step.value.text, model: targetModel })}\n\n`);
            }
          }
        }
        res.write(
          `data: ${JSON.stringify({ done: true, model: targetModel, switchedToFreeModel })}\n\n`
        );
        res.end();
      };

      try {
        await runChat(selectedModel, thinkingLevel, false);
        return;
      } catch (primaryErr) {
        const parsedPrimary = parseServerlessGeminiError(primaryErr, 'Chat error', isGoogleUser);
        if (!res.headersSent && parsedPrimary.isQuotaError && !isGoogleUser) {
          sendJson(res, 429, {
            error: parsedPrimary.message,
            code: 'QUOTA_EXCEEDED_GUEST',
            quotaExceeded: true,
            requiresGoogleLogin: true,
          });
          return;
        }
        if (
          !res.headersSent &&
          selectedModel !== 'gemini-3.5-flash-lite' &&
          (parsedPrimary.status === 503 || parsedPrimary.isQuotaError) &&
          isGoogleUser
        ) {
          await runChat('gemini-3.5-flash-lite', undefined, true);
          return;
        }
        if (
          !res.headersSent &&
          selectedModel === 'gemini-3.5-flash-lite' &&
          parsedPrimary.status === 503
        ) {
          await runChat('gemini-4-hydrogen', ThinkingLevel.LOW, false);
          return;
        }
        throw primaryErr;
      }
    }

    if (action === 'decisions') {
      const { input, questions } = body;
      if (!input || !questions || typeof questions !== 'object') {
        sendJson(res, 400, { error: "Missing 'input' or 'questions'." });
        return;
      }
      const ai = getAiClient(true);
      const result = await ai.decisions.create({
        model: 'gemini-decision-1',
        input,
        questions,
      });
      sendJson(res, 200, { answers: result.answers, model: 'gemini-decision-1' });
      return;
    }

    if (action === 'translate') {
      const { texts, targetLanguage } = body;
      if (!texts || typeof texts !== 'object' || !targetLanguage || typeof targetLanguage !== 'string') {
        sendJson(res, 400, { error: "Missing 'texts' object or 'targetLanguage' string." });
        return;
      }
      if (!getGeminiApiKey()) {
        sendJson(res, 200, {
          unavailable: true,
          reason: 'GEMINI_KEY_UNAVAILABLE',
          translations: null,
          message: 'Translation API key unavailable; using bundled strings.',
        });
        return;
      }
      const ai = getAiClient(true);
      const prompt = [
        `Translate the JSON object string values into ${targetLanguage}.`,
        'Return valid JSON only matching the exact keys. Preserve {{placeholder}} tokens and Arabic text verbatim.',
        `Input JSON: ${JSON.stringify(texts)}`,
      ].join('\n');
      const response = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: prompt,
        config: { responseMimeType: 'application/json' },
      });
      const stripped = (response.text ?? '{}').replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
      const firstBrace = stripped.indexOf('{');
      const lastBrace = stripped.lastIndexOf('}');
      const jsonStr = firstBrace !== -1 && lastBrace > firstBrace ? stripped.slice(firstBrace, lastBrace + 1) : stripped;
      sendJson(res, 200, { translations: JSON.parse(jsonStr) });
      return;
    }

    if (action === 'transcribe') {
      const { audioBase64, mimeType, languageHint } = body;
      if (!audioBase64 || typeof audioBase64 !== 'string' || !mimeType || typeof mimeType !== 'string') {
        sendJson(res, 400, { error: "Missing 'audioBase64' or 'mimeType'." });
        return;
      }
      if (!getGeminiApiKey()) {
        sendJson(res, 200, {
          unavailable: true,
          reason: 'GEMINI_KEY_UNAVAILABLE',
          errorCode: 'GEMINI_KEY_UNAVAILABLE',
          transcription: null,
          message: 'Gemini transcription is currently unavailable; using browser fallback.',
        });
        return;
      }
      const ai = getAiClient(true);
      const cleanMimeType = mimeType.split(';')[0].trim() || 'audio/webm';
      const prompt = languageHint
        ? `Transcribe this ${languageHint} audio accurately. Output only the transcribed text.`
        : 'Transcribe this audio accurately. Output only the transcribed text.';

      const runTranscribe = (model: string) =>
        ai.models.generateContent({
          model,
          contents: {
            parts: [{ inlineData: { mimeType: cleanMimeType, data: audioBase64 } }, { text: prompt }],
          },
        });

      let response;
      let activeModel = 'gemini-3.5-transcribe';
      let switchedToFreeModel = false;
      try {
        response = await runTranscribe(activeModel);
      } catch (primaryErr) {
        const parsedPrimary = parseServerlessGeminiError(
          primaryErr,
          'Failed to transcribe audio.',
          isGoogleUser
        );
        if (parsedPrimary.isQuotaError && !isGoogleUser) {
          sendJson(res, 429, {
            error: parsedPrimary.message,
            code: 'QUOTA_EXCEEDED_GUEST',
            quotaExceeded: true,
            requiresGoogleLogin: true,
          });
          return;
        }
        if ((parsedPrimary.isQuotaError && isGoogleUser) || parsedPrimary.status === 503) {
          activeModel = 'gemini-3.5-flash-lite';
          switchedToFreeModel = true;
          response = await runTranscribe(activeModel);
        } else {
          throw primaryErr;
        }
      }

      sendJson(res, 200, {
        transcription: (response.text ?? '').trim(),
        model: activeModel,
        switchedToFreeModel,
      });
      return;
    }

    if (action === 'analyze-recitation') {
      const {
        audioBase64,
        mimeType,
        textToAnalyze,
        languageHint = 'Arabic',
        responseLanguage = 'English',
      } = body;
      if (!audioBase64 || typeof audioBase64 !== 'string' || !mimeType || typeof mimeType !== 'string') {
        sendJson(res, 400, { error: "Missing 'audioBase64' or 'mimeType'." });
        return;
      }
      if (!getGeminiApiKey()) {
        sendJson(res, 200, {
          unavailable: true,
          reason: 'GEMINI_KEY_UNAVAILABLE',
          errorCode: 'GEMINI_KEY_UNAVAILABLE',
          message: 'Gemini recitation analysis is currently unavailable; using local fallback.',
        });
        return;
      }
      const ai = getAiClient(true);
      const safeLang =
        typeof responseLanguage === 'string' && /^[a-zA-Z ()/-]{2,40}$/.test(responseLanguage.trim())
          ? responseLanguage.trim()
          : 'English';
      const cleanMimeType = mimeType.split(';')[0].trim() || 'audio/webm';
      const prompt = textToAnalyze
        ? `Listen carefully to the user's ${languageHint} recitation audio and compare it to the target text: "${textToAnalyze}". Evaluate makhraj, intonation, tajwid, and fluency in ${safeLang} with integer scores 0-100.`
        : `Listen carefully to the user's ${languageHint} Quran recitation audio. Evaluate makhraj, intonation, tajwid, and fluency in ${safeLang} with integer scores 0-100.`;

      const runAnalyze = (model: string, lowThinking: boolean) =>
        ai.models.generateContent({
          model,
          contents: {
            parts: [{ inlineData: { mimeType: cleanMimeType, data: audioBase64 } }, { text: prompt }],
          },
          config: {
            responseMimeType: 'application/json',
            ...(lowThinking ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                feedback: { type: Type.STRING },
                score: { type: Type.INTEGER },
                makhrajScore: { type: Type.INTEGER },
                intonationScore: { type: Type.INTEGER },
                fluencyScore: { type: Type.INTEGER },
                makhrajFeedback: { type: Type.STRING },
                intonationFeedback: { type: Type.STRING },
                fluencyFeedback: { type: Type.STRING },
              },
              required: ['feedback', 'score', 'makhrajScore', 'intonationScore', 'fluencyScore'],
            },
          },
        });

      let analysisResponse;
      try {
        analysisResponse = await runAnalyze('gemini-4-hydrogen', true);
      } catch (primaryErr) {
        const parsedPrimary = parseServerlessGeminiError(
          primaryErr,
          'Failed to analyze recitation.',
          isGoogleUser
        );
        if (parsedPrimary.isQuotaError && !isGoogleUser) {
          throw primaryErr;
        }
        if (parsedPrimary.isQuotaError || parsedPrimary.status === 503) {
          analysisResponse = await runAnalyze('gemini-3.5-flash-lite', false);
        } else {
          throw primaryErr;
        }
      }

      const rawJson = (analysisResponse.text ?? '{}').replace(/^```json\s*|```\s*$/g, '').trim();
      const parsed = JSON.parse(rawJson);
      sendJson(res, 200, {
        feedback: typeof parsed.feedback === 'string' ? parsed.feedback : 'Recitation analysis completed.',
        score: parsed.score,
        makhrajScore: parsed.makhrajScore ?? parsed.score,
        intonationScore: parsed.intonationScore ?? parsed.score,
        fluencyScore: parsed.fluencyScore ?? parsed.score,
        makhrajFeedback: parsed.makhrajFeedback,
        intonationFeedback: parsed.intonationFeedback,
        fluencyFeedback: parsed.fluencyFeedback,
      });
      return;
    }

    if (action === 'speech') {
      const { text, voice = 'Kore' } = body;
      if (!text || typeof text !== 'string') {
        sendJson(res, 400, { error: "Missing or invalid 'text' field." });
        return;
      }
      if (!getGeminiApiKey()) {
        sendJson(res, 200, {
          unavailable: true,
          reason: 'GEMINI_KEY_UNAVAILABLE',
          message: 'Gemini speech service unavailable; use Web Speech fallback.',
        });
        return;
      }
      const ai = getAiClient(true);
      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [{ role: 'user', parts: [{ text }] }],
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
          },
        },
      });
      const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      if (!inlineData?.data) {
        sendJson(res, 502, { error: 'No audio data received from Gemini API.' });
        return;
      }
      sendJson(res, 200, { audio: inlineData.data, mimeType: inlineData.mimeType || 'audio/wav' });
      return;
    }

    sendJson(res, 404, { error: `Unknown Gemini action: ${action}` });
  } catch (err) {
    const parsed = parseServerlessGeminiError(err, 'AI service request failed.', isGoogleUser);
    if (res.headersSent) {
      res.write(
        `data: ${JSON.stringify({
          error: parsed.message,
          code: parsed.code,
          quotaExceeded: parsed.isQuotaError,
          requiresGoogleLogin: parsed.requiresGoogleLogin,
        })}\n\n`
      );
      res.end();
      return;
    }
    sendJson(res, parsed.status, {
      error: parsed.message,
      code: parsed.code,
      quotaExceeded: parsed.isQuotaError,
      requiresGoogleLogin: parsed.requiresGoogleLogin,
    });
  }
}
