import crypto from 'crypto';

const DAILY_FREE_LIMIT = 10;

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const { text, image, mode, licenseKey } = req.body;
    const isOcrMode = mode === 'ocr' && Boolean(image);

    if (!isOcrMode && (!text || text.trim().length < 50)) {
        return res.status(400).json({ error: '文章字數過少，至少需要 50 字以上。' });
    }

    const isProUser = Boolean(licenseKey && licenseKey.trim().length >= 6);
    const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    let remainingToday = null;

    // 1. 後端 IP 級別防無痕限流（OCR 逐頁辨識階段不重複扣次數，僅在最終分析階段扣 1 次）
    if (!isOcrMode && !isProUser && redisUrl && redisToken) {
        try {
            const forwarded = req.headers['x-forwarded-for'];
            const clientIp = forwarded ? forwarded.split(',')[0].trim() : (req.socket?.remoteAddress || 'unknown');
            const userAgent = req.headers['user-agent'] || '';
            const todayStr = new Date().toISOString().slice(0, 10);

            const visitorHash = crypto
                .createHash('sha256')
                .update(`${clientIp}_${userAgent.slice(0, 80)}`)
                .digest('hex')
                .slice(0, 24);

            const redisKey = `free_quota:${todayStr}:${visitorHash}`;

            const getRes = await fetch(`${redisUrl}/get/${redisKey}`, {
                headers: { Authorization: `Bearer ${redisToken}` }
            });
            const getData = await getRes.json();
            const currentCount = parseInt(getData.result || '0', 10);

            if (currentCount >= DAILY_FREE_LIMIT) {
                return res.status(429).json({
                    error: `您今日的免費檢測額度（${DAILY_FREE_LIMIT} 次）已用完，請明日再試，或點擊右上角「升級無限版」解鎖無限制檢測。`,
                    quotaExceeded: true
                });
            }

            const incrRes = await fetch(`${redisUrl}/incr/${redisKey}`, {
                headers: { Authorization: `Bearer ${redisToken}` }
            });
            const incrData = await incrRes.json();
            const newCount = parseInt(incrData.result || '1', 10);

            if (newCount === 1) {
                await fetch(`${redisUrl}/expire/${redisKey}/86400`, {
                    headers: { Authorization: `Bearer ${redisToken}` }
                });
            }

            remainingToday = Math.max(0, DAILY_FREE_LIMIT - newCount);
        } catch (redisErr) {
            console.error('Upstash Redis check skipped:', redisErr);
        }
    }

    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
        return res.status(500).json({ error: '伺服器尚未設定 OPENROUTER_API_KEY 環境變數' });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), isOcrMode ? 20000 : 12000);

    try {
        // 模式 A：單頁手寫稿紙視覺轉錄（每次只處理 1 張圖片，穩定不報錯）
        if (isOcrMode) {
            const ocrRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
                method: 'POST',
                signal: controller.signal,
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`,
                    'HTTP-Referer': 'https://chinese-ai-detector.vercel.app',
                    'X-Title': 'Chinese AI Detector OCR'
                },
                body: JSON.stringify({
                    models: [
                        'google/gemma-4-31b-it:free',
                        'qwen/qwen3-vl-30b-a3b-instruct:free',
                        'nvidia/nemotron-nano-12b-v2-vl:free'
                    ],
                    messages: [
                        {
                            role: 'user',
                            content: [
                                {
                                    type: 'text',
                                    text: '你是一個精準的中文手寫稿紙辨識助手。請逐字轉錄這張學生作文圖片中的所有手寫文字（包括題目與正文），自動忽略稿紙方格線、塗改劃掉的字以及頁碼，保留原本的分段換行。請直接輸出辨識出的文章純文字，不要加任何解釋、標題或引號。'
                                },
                                {
                                    type: 'image_url',
                                    image_url: { url: image }
                                }
                            ]
                        }
                    ],
                    temperature: 0.1,
                    max_tokens: 1500
                })
            });

            clearTimeout(timeoutId);
            const ocrData = await ocrRes.json();
            if (!ocrRes.ok) {
                throw new Error(ocrData.error?.message || '視覺模型暫時忙碌，請稍後再試');
            }

            let transcribed = (ocrData.choices?.[0]?.message?.content || '').trim();
            transcribed = transcribed.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
            return res.status(200).json({ extracted_text: transcribed });
        }

        // 模式 B：繁體中文深度 AI 寫作痕跡鑑識
        const systemPrompt = `你是一位資深的繁體中文（香港與台灣教育界）AI 文本鑑識專家與寫作指導教授。請對學生文章進行深度鑑識分析，並嚴格只輸出合法的 JSON 格式（不要包含 \`\`\`json 或任何解釋文字），必須包含以下四個欄位：
{
  "ai_probability": 0到100之間的整數,
  "risk_level": "高風險" 或 "中度風險" 或 "低風險",
  "reasoning": "120至180字的簡明專業分析：從【句式結構規律性】、【連接詞與套路慣用語（如首先、其次、總而言之、隨著...發展）】、【情感溫度與個人經驗細節】三個維度點評，並給出教師訪談建議。",
  "ai_sentences": ["從原文中精準複製出 2 到 4 句最具有 AI 生成特徵的完整句子（若為純人類寫作則回傳空陣列 []）"]
}`;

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
                    'qwen/qwen3.8-27b:free',
                    'google/gemma-4-31b-it:free',
                    'nvidia/nemotron-3-ultra-550b-a55b:free'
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
        rawContent = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        rawContent = rawContent.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
        
        const result = JSON.parse(rawContent);
        if (remainingToday !== null) {
            result.remaining_today = remainingToday;
        }
        return res.status(200).json(result);

    } catch (error) {
        clearTimeout(timeoutId);
        if (error.name === 'AbortError') {
            return res.status(504).json({ error: '伺服器目前尖峰排隊超時，請再按一次「開始 AI 檢測」即可。' });
        }
        return res.status(500).json({ error: error.message });
    }
}
