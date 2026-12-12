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
  "reasoning": "150至250字的深度專業分析見解：從【句式結構規律性】、【連接詞與套路慣用語（如首先、其次、總而言之、隨著...發展）】、【情感溫度與個人經驗細節】三個維度給出具體點評，並提供教師訪談建議。",
  "ai_sentences": ["從原文中精準複製出 2 到 5 句最具有 AI 生成特徵的完整句子（若為純人類寫作則回傳空陣列 []）"]
}`;

    // 免費模型自動備援清單（優先使用 OpenRouter 官方免費路由器，確保永不因單一模型下架而報錯）
    const freeModels = [
        'openrouter/free',
        'qwen/qwen3-235b-a22b:free',
        'google/gemma-3-27b-it:free',
        'meta-llama/llama-3.3-70b-instruct:free'
    ];

    let lastError = '所有免費模型目前皆無法連線';

    for (const model of freeModels) {
        try {
            const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`,
                    'HTTP-Referer': 'https://chinese-ai-detector.vercel.app',
                    'X-Title': 'Chinese AI Detector'
                },
                body: JSON.stringify({
                    model: model,
                    messages: [
                        { role: 'system', content: systemPrompt },
                        { role: 'user', content: `待分析文章：\n${text}` }
                    ],
                    temperature: 0.2
                })
            });

            const data = await response.json();
            if (!response.ok) {
                lastError = data.error?.message || `模型 ${model} 呼叫失敗`;
                continue; // 自動切換下一個免費模型重試
            }

            let rawContent = data.choices[0].message.content.trim();
            rawContent = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
            rawContent = rawContent.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
            
            const result = JSON.parse(rawContent);
            return res.status(200).json(result);

        } catch (error) {
            lastError = error.message;
        }
    }

    return res.status(500).json({ error: lastError });
}
