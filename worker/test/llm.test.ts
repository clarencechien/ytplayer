import { describe, it, expect, vi, afterEach } from 'vitest';
import { geminiGenerate, _resetThinkingMemo, type LlmUsage } from '../src/llm';

const okResponse = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });

afterEach(() => {
  vi.unstubAllGlobals();
  _resetThinkingMemo();
});

const thinkingRejected = () =>
  new Response(
    JSON.stringify({ error: { code: 400, message: 'Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.' } }),
    { status: 400 }
  );

describe('geminiGenerate thinking 檔位階梯（3.8-flash / Gemini 4 不支援 minimal）', () => {
  it('minimal 被拒 → 改送 low 成功；同模型下一次直接從 low 開始（省一趟 400）', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return init.body.includes('"minimal"') ? thinkingRejected() : okResponse('ok');
    });
    expect(await geminiGenerate('key', 'gemini-3.8-flash', 'p1')).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain('"thinkingLevel":"low"');

    expect(await geminiGenerate('key', 'gemini-3.8-flash', 'p2')).toBe('ok');
    expect(bodies).toHaveLength(3); // 記住了：直接 low
    expect(bodies[2]).toContain('"thinkingLevel":"low"');

    // 記憶是 per model：別的模型照樣從 minimal 開始
    await geminiGenerate('key', 'gemini-3.5-flash-lite', 'p3').catch(() => undefined);
    expect(bodies[3]).toContain('"thinkingLevel":"minimal"');
  });

  it('low 也被拒 → 丟錯，絕不退回不帶 thinkingConfig（那是 high 思考、以輸出價計費）', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return thinkingRejected();
    });
    await expect(geminiGenerate('key', 'm', 'p')).rejects.toThrow(/thinking 檔位 low 被拒/);
    expect(bodies).toHaveLength(2);
    expect(bodies.every((b) => b.includes('thinkingConfig'))).toBe(true);
  });

  it('階梯外的檔位（例 high）被拒 → 直接丟，不亂改呼叫端指定的檔位', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      return thinkingRejected();
    });
    await expect(geminiGenerate('key', 'm', 'p', undefined, { level: 'high' })).rejects.toThrow('400');
    expect(calls).toBe(1);
  });

  it('budget 被拒 → 換成 level minimal（再照階梯爬）', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return init.body.includes('thinkingBudget') ? thinkingRejected() : okResponse('ok');
    });
    expect(await geminiGenerate('key', 'm', 'p', undefined, { budget: 0 })).toBe('ok');
    expect(bodies[1]).toContain('"thinkingLevel":"minimal"');
    expect(bodies[1]).not.toContain('thinkingBudget');
  });

  it('呼叫端要求 low 時不會被記憶降成 minimal；記憶只會往上提', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return okResponse('ok');
    });
    await geminiGenerate('key', 'm', 'p', undefined, { level: 'low' });
    expect(bodies[0]).toContain('"thinkingLevel":"low"');
  });

  it('回應的 modelVersion 傳給 onUsage（偵測官方靜默轉址：3.5-flash 實為 3.6-flash）', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] } }],
            usageMetadata: { totalTokenCount: 10, promptTokenCount: 8, candidatesTokenCount: 2 },
            modelVersion: 'gemini-3.6-flash',
          }),
          { status: 200 }
        )
    );
    let u: LlmUsage | undefined;
    await geminiGenerate('key', 'gemini-3.5-flash', 'p', (x) => (u = x));
    expect(u?.modelVersion).toBe('gemini-3.6-flash');
  });
});

describe('geminiGenerate 重試策略', () => {
  it('「User location is not supported」400 視為可重試（CF 出口 colo 輪替）', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { code: 400, message: 'User location is not supported for the API use.' } }), { status: 400 });
      }
      return okResponse('成功了');
    });
    const out = await geminiGenerate('key', 'model', 'prompt');
    expect(out).toBe('成功了');
    expect(calls).toBe(2);
  });

  it('其他 400：thinking 檔位往上爬一階探一次，仍 400 才丟 —— 永不送出不帶 thinkingConfig 的請求', async () => {
    let calls = 0;
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      calls++;
      bodies.push(init.body);
      return new Response(JSON.stringify({ error: { code: 400, message: 'Invalid argument: contents' } }), { status: 400 });
    });
    await expect(geminiGenerate('key', 'model', 'prompt')).rejects.toThrow('400');
    expect(calls).toBe(2);
    expect(bodies[0]).toContain('"thinkingLevel":"minimal"'); // 第一發帶預設旋鈕
    expect(bodies[0]).not.toContain('thinkingBudget'); // budget 與 level 永不同時送（400「only one of...」）
    expect(bodies[1]).toContain('"thinkingLevel":"low"'); // 探測發爬到 low，**不是**拿掉旋鈕（= 模型預設 high 思考）
  });

  it('連續 location 400 到達上限後丟錯（不無限重試）', { timeout: 15000 }, async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: 'User location is not supported for the API use.' } }), { status: 400 });
    });
    await expect(geminiGenerate('key', 'model', 'prompt')).rejects.toThrow('location is not supported');
    expect(calls).toBe(4);
  });

  it('429/5xx 照樣重試', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      if (calls < 3) return new Response('overloaded', { status: calls === 1 ? 429 : 503 });
      return okResponse('ok');
    });
    expect(await geminiGenerate('key', 'model', 'prompt')).toBe('ok');
    expect(calls).toBe(3);
  });
});

describe('模型解析：text 與看片路由分開', () => {
  it('看片路由吃 GEMINI_WATCH_MODEL，換 text 模型不會連帶換掉看片', async () => {
    const { modelOf, watchModelOf } = await import('../src/jobs');
    const env = { GEMINI_MODEL: 'gemini-3.8-flash', GEMINI_WATCH_MODEL: 'gemini-3.6-flash' } as never;
    expect(modelOf(env)).toBe('gemini-3.8-flash');
    expect(watchModelOf(env)).toBe('gemini-3.6-flash');
    // 沒設 GEMINI_WATCH_MODEL → 跟 GEMINI_MODEL（舊部署行為不變）
    expect(watchModelOf({ GEMINI_MODEL: 'x' } as never)).toBe('x');
    // ?model= 本輪覆寫兩條路都吃
    expect(watchModelOf(env, { modelOverride: 'y' } as never)).toBe('y');
  });
});
