/**
 * Cloudflare Worker: Sinh ICE Servers (STUN/TURN) bảo mật cho Stream Together
 * Gọi API Cloudflare Calls TURN để lấy ephemeral credentials (hết hạn sau ttl giây)
 */

// Danh sách các Origin được phép gọi API (CORS whitelist)
const ALLOWED_ORIGINS = [
  'https://hikarixls.github.io',
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5173'
];

function getCorsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const isAllowed = ALLOWED_ORIGINS.includes(origin) || origin.endsWith('.github.io');
  
  return {
    'Access-Control-Allow-Origin': isAllowed ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

export default {
  async fetch(request, env) {
    const corsHeaders = getCorsHeaders(request);

    // Xử lý CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    // Lấy config từ biến môi trường (Secrets) hoặc fallback nếu cấu hình sẵn
    const TURN_TOKEN_ID = env.TURN_TOKEN_ID || 'd8d7a3de212a2bb7e0f4d97472aed59b';
    const TURN_API_TOKEN = env.TURN_API_TOKEN || 'c5995e63e53f14fdd89bb3bc2359adfd6d9390035ae0c66c5f33756893c97337';

    if (!TURN_TOKEN_ID || !TURN_API_TOKEN) {
      return new Response(
        JSON.stringify({ error: 'Missing TURN credentials in worker environment' }),
        {
          status: 500,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
          },
        }
      );
    }

    try {
      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_TOKEN_ID}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${TURN_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: 86400 }), // 24 giờ
        }
      );

      if (!response.ok) {
        const errorText = await response.text();
        return new Response(
          JSON.stringify({
            error: `Cloudflare TURN API failed: ${response.status}`,
            details: errorText,
          }),
          {
            status: response.status,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json',
            },
          }
        );
      }

      const data = await response.json();

      // Chuẩn hóa định dạng iceServers thành array chuẩn RTCPeerConnection
      let iceServers = [];
      if (Array.isArray(data.iceServers)) {
        iceServers = data.iceServers;
      } else if (data.iceServers) {
        iceServers = [data.iceServers];
      }

      return new Response(
        JSON.stringify({
          iceServers,
          source: 'cloudflare-turn',
          generatedAt: new Date().toISOString(),
        }),
        {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          },
        }
      );
    } catch (err) {
      return new Response(
        JSON.stringify({
          error: 'Internal server error while generating ICE servers',
          message: err.message,
        }),
        {
          status: 500,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
          },
        }
      );
    }
  },
};
