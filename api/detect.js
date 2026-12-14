import crypto from 'crypto';

// 每日免註冊訪客免費上限（防止無痕視窗無限重置）
const DAILY_FREE_LIMIT = 3;

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const { text, licenseKey } = req.body;
    if (!text || text.trim().length < 50) {
        return res.status(400).json({ error: '文章字數過少，至少需要 50 字以上。' });
    }

    // 判斷是否為已啟用序號的專業版用戶
    const isProUser = Boolean(licenseKey && licenseKey.trim().length >= 6);

    // 1. 後端 IP 級別防無痕白嫖限流（僅針對未輸入序號的免費訪客）
    const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    let remainingToday = null;

    if (!isProUser && redisUrl && redisToken) {
        try {
            const forwarded = req.headers['x-forwarded-for'];
            const clientIp = forwarded ? forwarded.split(',')[0].trim() : (req.socket?.remoteAddress || 'unknown');
            const userAgent = req.headers['user-agent'] || '';
            const todayStr = new Date().toISOString().slice(0, 10); // UTC 日期 YYYY-MM-DD

            // 結合 IP 與瀏覽器特徵產生單向雜湊，兼顧隱私與防無痕繞過
            const visitorHash = crypto
                .createHash('sha256')
                .update(`${clientIp}_${userAgent.slice(0, 80)}`)
                .digest('hex')
                .slice(0, 24);

            const redisKey = `free_quota:${todayStr}:${visitorHash}`;

            // 查詢目前今日已使用次數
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

            // 扣除 1 次額度並設定 24 小時（86400 秒）後自動過期重置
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
            // 若 Redis 暫時連線波動，放行請求避免影響正常用戶體驗
            console.error('Upstash Redis check skipped:', redisErr);
        }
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
            return res.status(504).json({ error: '免費伺服器目前尖峰排隊超時（超過 12 秒），請再按一次「開始 AI 檢測」即可。' });
        }
        return res.status(500).json({ error: error.message });
    }
}
