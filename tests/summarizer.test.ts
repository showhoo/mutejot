import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeMeetingOffline,
  generateByokSummary,
  generateOfflineSummary,
} from "../src/ai/summarizer.js";
import {
  createSampleMeetingBundle,
  parseTranscriptText,
} from "../src/core/transcript-parser.js";
import type { ByokSettings } from "../src/shared/types.js";

test("Offline extractive summary extracts EN & ZH decisions, actions with deadlines, highlights, questions, and speaker share", () => {
  const enDemo = createSampleMeetingBundle("en");
  const enAnalysis = analyzeMeetingOffline(enDemo.utterances);

  assert.ok(enAnalysis.decisions.length >= 2, "Expected >= 2 decisions");
  assert.ok(enAnalysis.actions.length >= 3, "Expected >= 3 action items");
  assert.ok(
    enAnalysis.actions.some((a) => a.deadline && /friday|tomorrow|monday/i.test(a.deadline)),
    "Expected extracted deadline on action items",
  );
  assert.ok(enAnalysis.highlights.length >= 1);
  assert.ok(enAnalysis.questions.length >= 1);
  assert.ok(enAnalysis.topics.length >= 2);

  const execMd = generateOfflineSummary(enDemo.meeting, enDemo.utterances, "executive", "en");
  assert.match(execMd, /## Key Decisions/);
  assert.match(execMd, /## Action Items & Owners/);
  assert.match(execMd, /- \[ \]/);
  assert.match(execMd, /## Speaker Share/);

  const emailMd = generateOfflineSummary(enDemo.meeting, enDemo.utterances, "followup-email", "en");
  assert.match(emailMd, /# Subject:/);

  const bilingualMd = generateOfflineSummary(enDemo.meeting, enDemo.utterances, "bilingual", "en");
  assert.match(bilingualMd, /## Key Decisions/);
  assert.match(bilingualMd, /## 已定决策/);

  // Chinese demo
  const zhDemo = createSampleMeetingBundle("zh-CN");
  const zhAnalysis = analyzeMeetingOffline(zhDemo.utterances);
  assert.ok(zhAnalysis.decisions.length >= 2);
  assert.ok(zhAnalysis.actions.length >= 3);
  assert.ok(zhAnalysis.actions.some((a) => a.deadline && /明天|周五|下周一/.test(a.deadline)));
  const zhMd = generateOfflineSummary(zhDemo.meeting, zhDemo.utterances, "executive", "zh-CN");
  assert.match(zhMd, /## 行动项与待办清单/);
  assert.match(zhMd, /## 发言占比统计/);
});

test("Transcript parser imports .srt, .vtt, and plain-text transcripts cleanly", () => {
  const srt = [
    "1",
    "00:00:05,000 --> 00:00:09,000",
    "Alice: We decided to launch on Friday.",
    "",
    "2",
    "00:01:12,500 --> 00:01:18,000",
    "Bob: I will send the release checklist tomorrow.",
  ].join("\n");

  const parsedSrt = parseTranscriptText(srt, { title: "SRT Call" });
  assert.equal(parsedSrt.utterances.length, 2);
  assert.equal(parsedSrt.utterances[0]!.speaker, "Alice");
  assert.equal(parsedSrt.utterances[0]!.relativeSec, 5);
  assert.equal(parsedSrt.utterances[1]!.relativeSec, 73);

  const vtt = [
    "WEBVTT",
    "",
    "00:00:10.000 --> 00:00:14.000",
    "<v Carol>Can we support local Ollama?",
  ].join("\n");
  const parsedVtt = parseTranscriptText(vtt);
  assert.equal(parsedVtt.utterances.length, 1);
  assert.equal(parsedVtt.utterances[0]!.speaker, "Carol");
  assert.equal(parsedVtt.utterances[0]!.text, "Can we support local Ollama?");

  const plain = "[00:02:00] Dana: I will follow up by Monday.\n[00:02:20] Eli: Agreed.";
  const parsedPlain = parseTranscriptText(plain);
  assert.equal(parsedPlain.utterances.length, 2);
  assert.equal(parsedPlain.utterances[0]!.relativeSec, 120);
  assert.equal(parsedPlain.utterances[1]!.speaker, "Eli");
});

test("BYOK AI client formats OpenAI, Anthropic, Gemini (header key), and Ollama requests safely", async () => {
  const demo = createSampleMeetingBundle("en");
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url, headers, body });

    if (url.includes("openai.com")) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "# OpenAI Summary\n- Done" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("anthropic.com")) {
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: "# Claude Summary" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("googleapis.com")) {
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "# Gemini Summary" }] } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ message: { content: "# Ollama Local Summary" } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const syntheticKey = ["sk", "unit", "test", "9999"].join("-");

  const openaiOut = await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: syntheticKey,
      model: "gpt-4o-mini",
      templateId: "executive",
    },
    "en",
    mockFetch,
  );
  assert.match(openaiOut, /OpenAI Summary/);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${syntheticKey}`);

  const claudeOut = await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: syntheticKey,
      model: "claude-3-5-sonnet-latest",
      templateId: "actions",
    },
    "en",
    mockFetch,
  );
  assert.match(claudeOut, /Claude Summary/);
  assert.equal(calls[1]!.headers["x-api-key"], syntheticKey);

  const geminiOut = await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: syntheticKey,
      model: "gemini-2.5-flash",
      templateId: "executive",
    },
    "en",
    mockFetch,
  );
  assert.match(geminiOut, /Gemini Summary/);
  // Gemini API key MUST be in header, NEVER in URL query string
  assert.equal(calls[2]!.url.includes(syntheticKey), false);
  assert.equal(calls[2]!.headers["x-goog-api-key"], syntheticKey);

  const ollamaOut = await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      apiKey: "",
      model: "llama3.2",
      templateId: "eng-standup",
    },
    "en",
    mockFetch,
  );
  assert.match(ollamaOut, /Ollama Local Summary/);
  assert.equal(calls[3]!.url, "http://127.0.0.1:11434/api/chat");

  // Reject insecure remote HTTP URLs
  const badSettings: ByokSettings = {
    provider: "openai",
    baseUrl: "http://insecure.example.com/v1",
    apiKey: syntheticKey,
    model: "gpt-4o-mini",
    templateId: "executive",
  };
  await assert.rejects(
    () => generateByokSummary(demo.meeting, demo.utterances, badSettings, "en", mockFetch),
    /Invalid endpoint URL/i,
  );

  // Scrub echoed API key from HTTP error messages
  const errorFetch = (async () =>
    new Response(`Auth failed for key ${syntheticKey}`, { status: 401 })) as typeof fetch;
  await assert.rejects(
    () =>
      generateByokSummary(
        demo.meeting,
        demo.utterances,
        {
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: syntheticKey,
          model: "gpt-4o-mini",
          templateId: "executive",
        },
        "en",
        errorFetch,
      ),
    (err: Error) => {
      assert.equal(err.message.includes(syntheticKey), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});
