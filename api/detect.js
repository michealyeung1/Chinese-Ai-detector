export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const { text } = req.body;
    if (!text || text.length < 50) {
        return res.status(400).json({ error: '文章字數過少，至少需要 50 字以上。' });
    }

    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
        return res.status(500).json({ error: '伺服器尚未設定 OPENROUTER_API_KEY 環境變數' });
    }

    const systemPrompt = `你是一位資深的繁體中文（香港與台灣教育界）AI 文本鑑識專家與寫作指導教授。請對學生文章進行深度鑑識分析，並嚴格只輸出合法的 JSON 格式（不要包含 \`\`\`json 或任何解釋文字），必須包含以下四個欄位：
{
  "ai_probability": 0到100之間的整數,
  "risk_level": "高風險" 或 "中度風險" 或 "低風險",
  "reasoning": "120至180字的簡明專業分析：從【句式結構規律性】、【連接詞與套路慣用語（如首先、其次、總而言之、隨著...發展）】、【情感溫度與個人經驗細節】三個維度點評，並給出教師訪談建議。",
  "ai_sentences": ["從原文中精準複製出 2 到 4 句最具有 AI 生成特徵的完整句子（若為純人類寫作則回傳空陣列 []）"]
}`;

    // 設定 12 秒超時保護，防止尖峰時段卡死
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    try {
        const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            signal: controller.signal,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
                'HTTP-Referer': 'https://chinese-ai-detector.vercel.app',
                'X-Title': 'Chinese AI Detector'
            },
            body: JSON.stringify({
                models: [
                    'qwen/qwen3.8-27b:free',               // 第 1 順位：中文語感最強，抓 AI 句型最準
                    'google/gemma-4-31b-it:free',          // 第 2 順位：Google 託管最穩，Qwen 塞車時毫秒接手
                    'nvidia/nemotron-3-ultra-550b-a55b:free' // 第 3 順位：550B 深度推理兜底
                ],
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: `待分析文章：\n${text}` }
                ],
                temperature: 0.2,
                max_tokens: 800,
                reasoning: { effort: 'none' }
            })
        });

        clearTimeout(timeoutId);

        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error?.message || 'OpenRouter API 呼叫失敗');
        }

        let rawContent = data.choices[0].message.content.trim();
        // 自動清除可能殘留的思考標籤與 Markdown 程式碼區塊標記
        rawContent = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        rawContent = rawContent.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
        
        const result = JSON.parse(rawContent);
        return res.status(200).json(result);

    } catch (error) {
        clearTimeout(timeoutId);
        if (error.name === 'AbortError') {
            return res.status(504).json({ error: '免費伺服器目前尖峰排隊超時（超過 12 秒），請再按一次「開始 AI 檢測」即可。' });
        }
        return res.status(500).json({ error: error.message });
    }
}
