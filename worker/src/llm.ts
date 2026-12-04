// Gemini Generative Language API 呼叫。
// 可重試：429/5xx，以及「User location is not supported」400 —— CF Worker 的
// 出口 colo 會變（台灣流量常經香港，該區不被 Gemini 支援），同一請求重打
// 常會走到支援的出口，實測有效。其餘錯誤直接丟。
//
// thinking（docs/gemini-api-lessons.md §1）：Gemini 3.x 預設開推理，思考 token 以
// 「輸出價」計費。翻譯/修稿是機械性 JSON 轉換不需要推理 → 預設 thinkingLevel='minimal'。
// 為什麼不用 thinkingBudget：**budget 是預算不是硬上限**。本 repo 用真實翻譯 prompt 實測
// （2026-08-14，3.5-flash）：不設 → thoughts 1909（5.5×）、budget 128 → thoughts **507**（1.5×）、
// level minimal → **0**。早前量到「budget 128 → thoughts=0」是玩具 prompt 的巧合，不可依賴。
// 規則：budget 與 level 永不同時給（400「only one of...」）。
//
// 檔位被拒時**往上爬一階**（minimal → low），**永不退回「不帶 thinkingConfig」**：
// 3.7/3.8-flash 與 Gemini 4 系列不支援 minimal（400「Thinking level MINIMAL is not supported」），
// 舊版這裡會拿掉旋鈕重試 = 用模型預設（high）思考 —— 正是 2026-08 帳單事故的形狀，而且不報錯。
// 爬到 low 仍被拒就丟錯：寧可看得見地失敗，也不要安靜地燒錢（docs/gemini-api-2026-12.md）。
// 爬到哪一階會記在 isolate 內（per model），之後的呼叫直接從那階開始，省一趟 400。

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type LlmFn = (prompt: string) => Promise<string>;

export interface LlmUsage {
  total: number;
  prompt: number;
  output: number;
  thoughts: number;
  // 實際服務的模型（回應的 modelVersion）。官方 deprecate 時會**靜默轉址**：
  // 2026-10-08 起 gemini-3.5-flash 一律由 3.6-flash 服務，不看這欄完全不會知道
  modelVersion?: string;
}

// 便宜到貴的檔位階梯。被拒就往上一階；階梯外的檔位（medium/high…）被拒就直接丟錯
export const THINKING_LADDER = ['minimal', 'low'] as const;
const levelFloor = new Map<string, string>(); // model → 實測可用的最低檔位（isolate 內記憶）
export const _resetThinkingMemo = () => levelFloor.clear(); // 測試用

const rank = (level: string): number => (THINKING_LADDER as readonly string[]).indexOf(level);

// 二選一，永不同時送出。null = 不帶 thinkingConfig（用模型預設）
export type Thinking = { level: string } | { budget: number } | null;

const MAX_ATTEMPTS = 4;

export async function geminiGenerate(
  apiKey: string,
  model: string,
  prompt: string,
  onUsage?: (u: LlmUsage) => void,
  thinking: Thinking = { level: 'minimal' }
): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  let think = thinking;
  // 之前已爬過階梯的模型直接從可用檔位開始（只往上提，不會把呼叫端要的 low 降成 minimal）
  if (think && 'level' in think) {
    const floor = levelFloor.get(model);
    if (floor && rank(think.level) >= 0 && rank(floor) > rank(think.level)) think = { level: floor };
  }
  for (let attempt = 0; ; attempt++) {
    const thinkingConfig = think
      ? 'level' in think
        ? { thinkingLevel: think.level }
        : { thinkingBudget: think.budget }
      : undefined;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          ...(thinkingConfig ? { thinkingConfig } : {}),
        },
      }),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        usageMetadata?: {
          totalTokenCount?: number;
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
        };
        candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }>;
        modelVersion?: string;
      };
      const u = data.usageMetadata;
      if (onUsage && u?.totalTokenCount) {
        onUsage({
          total: u.totalTokenCount,
          prompt: u.promptTokenCount ?? 0,
          output: u.candidatesTokenCount ?? 0,
          thoughts: u.thoughtsTokenCount ?? 0,
          modelVersion: data.modelVersion,
        });
      }
      const cand = data.candidates?.[0];
      const text = (cand?.content?.parts ?? []).map((p) => p.text ?? '').join('');
      if (!text) throw new Error(`Gemini 回應無文字（finishReason: ${cand?.finishReason ?? '未知'}）`);
      return text;
    }
    const body = (await res.text()).slice(0, 300);
    // 模型不接受這個 thinking 旋鈕 → 往上爬一階（budget 被拒先換成 level minimal）。
    // Google 的 400 訊息很泛，「invalid argument」也視為此類；若真是別的問題，爬完階梯同樣會 400 正常拋出
    if (res.status === 400 && think != null && /thinking|invalid argument/i.test(body)) {
      const next =
        'budget' in think ? THINKING_LADDER[0] : rank(think.level) >= 0 ? THINKING_LADDER[rank(think.level) + 1] : undefined;
      if (next) {
        think = { level: next };
        if (next !== THINKING_LADDER[0]) levelFloor.set(model, next);
        continue;
      }
      throw new Error(
        `Gemini API 400（thinking 檔位 ${'level' in think ? think.level : `budget ${think.budget}`} 被拒；` +
          `不退回模型預設思考 —— 預設是 high，thoughts 以輸出價計費）: ${body}`
      );
    }
    const retryable =
      res.status === 429 || res.status >= 500 || (res.status === 400 && body.includes('location is not supported'));
    if (attempt < MAX_ATTEMPTS - 1 && retryable) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    throw new Error(`Gemini API ${res.status}: ${body}`);
  }
}
