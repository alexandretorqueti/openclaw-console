import assert from "node:assert/strict";
import test from "node:test";
import {
  buildModelParamsPatch, classifyProvider, contextFromLaunchArgs, formatCmd, hostnameFromBaseUrl,
  locationFromLaunchArgs, matchContainer, modelFromLaunchArgs, normalizeLmStudioModels,
  normalizeOpenAiModels, originOf, portFromBaseUrl, probeBaseUrl, readProviderConfig,
  type DockerContainerInfo,
} from "./providers.js";

const container = (over: Partial<DockerContainerInfo> & { name: string }): DockerContainerInfo => ({
  image: "x", state: "running", status: "Up", health: "none", ips: [], ports: [], cmd: [], ...over,
});

test("readProviderConfig extrai providers e defaults da config do Gateway", () => {
  const config = {
    models: { providers: {
      vllm: { api: "openai-completions", baseUrl: "http://vllm:8000/v1", models: [{ id: "qwen3.8-27b-awq" }, { id: 42 }, { name: "sem-id" }] },
      lmstudio: { baseUrl: "http://host.docker.internal:6280/lmstudio/v1", models: [] },
    } },
    agents: { defaults: { models: {
      "vllm/qwen3.8-27b-awq": { alias: "VLLM Qwen3.8 27B AWQ", params: { max_tokens: 8192, temperature: 0.7, num_gpu: null, junk: { a: 1 } } },
      broken: "não-objeto",
    } } },
  };
  const parsed = readProviderConfig(config);
  assert.equal(parsed.providers.length, 2);
  assert.deepEqual(parsed.providers[0], { id: "vllm", api: "openai-completions", baseUrl: "http://vllm:8000/v1", modelIds: ["qwen3.8-27b-awq"] });
  assert.deepEqual(parsed.defaults, [
    { ref: "vllm/qwen3.8-27b-awq", alias: "VLLM Qwen3.8 27B AWQ", params: { max_tokens: 8192, temperature: 0.7, num_gpu: null } },
  ]);
});

test("classifyProvider distingue container, host-process e nuvem", () => {
  assert.equal(classifyProvider("http://vllm:8000/v1"), "container");
  assert.equal(classifyProvider("http://172.17.0.1:1237/v1"), "container");
  assert.equal(classifyProvider("http://host.docker.internal:6280/lmstudio/v1"), "host-process");
  assert.equal(classifyProvider("http://127.0.0.1:12360/v1"), "host-process");
  assert.equal(classifyProvider("https://api.deepseek.com/v1"), "cloud");
  assert.equal(classifyProvider(undefined), "cloud");
  assert.equal(classifyProvider("nada"), "cloud");
});

test("hostname/port extraem do baseUrl", () => {
  assert.equal(hostnameFromBaseUrl("http://VLLM:8000/v1"), "vllm");
  assert.equal(portFromBaseUrl("http://vllm:8000/v1"), 8000);
  assert.equal(portFromBaseUrl("https://api.deepseek.com/v1"), 443);
  assert.equal(portFromBaseUrl("http://x"), 80);
});

test("matchContainer casa por nome do host e depois por porta publicada", () => {
  const containers = new Map([
    ["vllm-small", container({ name: "vllm-small", ports: [8001] })],
    ["llama-cpu-4b", container({ name: "llama-cpu-4b", ports: [1237] })],
  ]);
  assert.equal(matchContainer({ id: "vllm-small", baseUrl: "http://vllm-small:8000/v1" }, containers), "vllm-small");
  assert.equal(matchContainer({ id: "llama-cpu-4b", baseUrl: "http://172.17.0.1:1237/v1" }, containers), "llama-cpu-4b");
  assert.equal(matchContainer({ id: "vllm", baseUrl: "http://vllm:8000/v1" }, containers), undefined);
});

test("probeBaseUrl reescreve para o host network do console", () => {
  assert.equal(probeBaseUrl("http://host.docker.internal:6280/lmstudio/v1", undefined), "http://127.0.0.1:6280/lmstudio/v1");
  assert.equal(probeBaseUrl("http://vllm:8000/v1", container({ name: "vllm", ips: ["172.17.0.5"] })), "http://172.17.0.5:8000/v1");
  assert.equal(probeBaseUrl("http://172.17.0.1:1237/v1", undefined), "http://127.0.0.1:1237/v1");
  assert.equal(probeBaseUrl("https://api.deepseek.com/v1/", undefined), "https://api.deepseek.com/v1");
});

test("originOf remove sufixos /v1 e /api/v0", () => {
  assert.equal(originOf("http://127.0.0.1:8001/v1"), "http://127.0.0.1:8001");
  assert.equal(originOf("http://127.0.0.1:12360/api/v0"), "http://127.0.0.1:12360");
  assert.equal(originOf("http://127.0.0.1:6280/lmstudio/v1"), "http://127.0.0.1:6280/lmstudio");
});

test("locationFromLaunchArgs interpreta llama-server e vllm", () => {
  const llamaShell = ["/bin/sh", "-c", "cd /opt/llama-server && ./llama-server -m /model/Qwen3.5-4B-Q8_0.gguf -c 131072 -t 24 -ngl 0 --host 0.0.0.0 --port 8080 --alias qwen3.5-4b --no-webui"];
  assert.equal(locationFromLaunchArgs(llamaShell), "ram");
  assert.equal(contextFromLaunchArgs(llamaShell), 131072);
  assert.equal(modelFromLaunchArgs(llamaShell), "/model/Qwen3.5-4B-Q8_0.gguf");
  assert.equal(locationFromLaunchArgs(["./llama-server", "-ngl", "999"]), "vram");
  assert.equal(locationFromLaunchArgs(["./llama-server", "--n-gpu-layers=20"]), "mixed");
  assert.equal(locationFromLaunchArgs(["python", "-m", "vllm.entrypoints.openai.api_server", "--model", "x", "--gpu-memory-utilization", "0.95"]), "vram");
  assert.equal(contextFromLaunchArgs(["python", "-m", "vllm.entrypoints.openai.api_server", "--model", "x", "--max-model-len", "163840"]), 163840);
  assert.equal(locationFromLaunchArgs([]), undefined);
});

test("normalizeOpenAiModels / normalizeLmStudioModels são tolerantes", () => {
  const openAi = normalizeOpenAiModels({ object: "list", data: [{ id: "qwen3-30b-a3b", max_model_len: 73728, root: "cyankiwi/x" }, { id: " " }, 42] });
  assert.deepEqual(openAi.map((m) => m.id), ["qwen3-30b-a3b"]);
  assert.equal(openAi[0].maxModelLen, 73728);
  const lms = normalizeLmStudioModels({ data: [{ id: "gemma-2-9b-it", state: "loaded", quantization: "MXFP4" }, { id: "x", state: "not_loaded" }, null] });
  assert.deepEqual(lms, [{ id: "gemma-2-9b-it", state: "loaded", quantization: "MXFP4" }, { id: "x", state: "not_loaded" }]);
});

test("matchContainer nunca casa nuvem por porta publicada", () => {
  const containers = new Map([["meu-servidor-nginx", container({ name: "meu-servidor-nginx", ports: [443, 80] })]]);
  assert.equal(matchContainer({ id: "deepseek", baseUrl: "https://api.deepseek.com/v1" }, containers, { allowPortMatch: false }), undefined);
  assert.equal(matchContainer({ id: "vllm", baseUrl: "http://vllm:8000/v1" }, containers, { allowPortMatch: false }), undefined);
});

test("probeBaseUrl mantém host-gateway em 127.0.0.1 (porta publicada) e só troca nome de container por IP", () => {
  const llama = container({ name: "llama-cpu-4b", ips: ["172.18.0.5"], ports: [1237] });
  assert.equal(probeBaseUrl("http://172.17.0.1:1237/v1", llama), "http://127.0.0.1:1237/v1");
  assert.equal(probeBaseUrl("http://llama-cpu-4b:8080/v1", llama), "http://172.18.0.5:8080/v1");
  assert.equal(probeBaseUrl("http://localhost:8880/v1", llama), "http://127.0.0.1:8880/v1");
});

test("buildModelParamsPatch faz merge com null-removal no caminho certo", () => {
  const patch = JSON.parse(buildModelParamsPatch("vllm-small/qwen3-30b-a3b", { max_tokens: 4096, num_gpu: null }));
  assert.deepEqual(patch, { agents: { defaults: { models: { "vllm-small/qwen3-30b-a3b": { params: { max_tokens: 4096, num_gpu: null } } } } } });
});

test("formatCmd cita argumentos com espaços", () => {
  assert.equal(formatCmd(["./llama-server", "-ngl", "0"]), "./llama-server -ngl 0");
  assert.equal(formatCmd(["--kernel-config", '{"a": 1}']), "--kernel-config '{\"a\": 1}'");
});

// ── Logs ao vivo (demux do stream Docker) ──────────────────────────────────

import { demuxDockerLog, parsePrometheusMetrics, slotsBusy, vllmMetrics, type DockerLogState } from "./providers.js";

function muxFrame(stream: number, payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

test("demuxDockerLog desmonta frames multiplexados stdout/stderr", () => {
  const state: DockerLogState = { mode: "unknown", buffer: Buffer.alloc(0) };
  const lines = demuxDockerLog(state, Buffer.concat([
    muxFrame(1, "2026-12-02T18:00:00.123456789Z hello\n"),
    muxFrame(2, "err linha\n"),
  ]));
  assert.deepEqual(lines, [
    { stream: "stdout", ts: Date.parse("2026-12-02T18:00:00.123456789Z"), text: "hello" },
    { stream: "stderr", text: "err linha" },
  ]);
});

test("demuxDockerLog acumula linha parcial entre chunks", () => {
  const state: DockerLogState = { mode: "unknown", buffer: Buffer.alloc(0) };
  const a = demuxDockerLog(state, muxFrame(1, "parcial "));
  assert.deepEqual(a, []);
  const b = demuxDockerLog(state, Buffer.concat([muxFrame(1, "completa\nfim "), muxFrame(1, "1\n")]).subarray(0));
  assert.equal(b[0]!.text, "parcial completa");
  assert.equal(b[1]!.text, "fim 1");
});

test("demuxDockerLog trata tty (texto cru) quando magic não bate", () => {
  const state: DockerLogState = { mode: "unknown", buffer: Buffer.alloc(0) };
  const lines = demuxDockerLog(state, Buffer.from("linha 1\nlinha 2\n", "utf8"));
  assert.deepEqual(lines.map((l) => l.text), ["linha 1", "linha 2"]);
  assert.equal(state.mode, "raw");
});

test("parsePrometheusMetrics soma séries e ignora comentários", () => {
  const text = [
    "# HELP vllm:generation_tokens_total Total",
    "# TYPE vllm:generation_tokens_total counter",
    'vllm:generation_tokens_total{model_name="qwen"} 1000',
    "vllm:num_requests_running 2",
    "vllm:gpu_cache_usage_perc 0.375",
    "broken line here",
  ].join("\n");
  const metrics = parsePrometheusMetrics(text);
  assert.equal(metrics.get("vllm:generation_tokens_total"), 1000);
  assert.equal(metrics.get("vllm:num_requests_running"), 2);
  assert.equal(metrics.get("vllm:gpu_cache_usage_perc"), 0.375);
});

test("vllmMetrics calcula tok/s por delta entre sondas e KV em %", () => {
  const samples = new Map<string, { at: number; generated: number }>();
  const first = vllmMetrics(samples, "vllm", parsePrometheusMetrics(
    "vllm:generation_tokens_total 100\nvllm:num_requests_running 1\nvllm:gpu_cache_usage_perc 0.5\n",
  ), 1_000);
  assert.equal(first.genTokPerSec, undefined); // primeira sonda só grava baseline
  assert.equal(first.running, 1);
  assert.equal(first.kvPct, 50);
  const second = vllmMetrics(samples, "vllm", parsePrometheusMetrics("vllm:generation_tokens_total 300\n"), 11_000);
  assert.equal(second.genTokPerSec, 20); // 200 tokens / 10s
});

test("slotsBusy detecta geração pelo estado dos slots", () => {
  assert.equal(slotsBusy([{ state: "idle" }, { state: "running" }]), true);
  assert.equal(slotsBusy([{ state: "idle" }]), false);
  assert.equal(slotsBusy({ error: "404" }), undefined);
  assert.equal(slotsBusy([]), undefined);
});
