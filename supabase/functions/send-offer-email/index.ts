
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const allowedOrigins = [
  "https://www.geniusent.co.uk",
  "https://geniusent.co.uk",
  "https://www.geneiusentertainment.com",
  "https://geneiusentertainment.com",
];

function corsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": allowedOrigins.includes(origin)
      ? origin
      : allowedOrigins[0],
    "Access-Control-Allow-Headers":
      "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
}

function reply(req: Request, status: number, data: unknown) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(req),
      "Content-Type": "application/json",
    },
  });
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character] || character,
  );
}

function pounds(pence: number): string {
  return "£" + (Number(pence || 0) / 100).toFixed(2);
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(
    new Uint8Array(buffer),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      headers: corsHeaders(req),
    });
  }

  if (req.method !== "POST") {
    return reply(req, 405, { error: "Method not allowed" });
  }

  try {
    const authorization = req.headers.get("Authorization") || "";

    if (!authorization.startsWith("Bearer ")) {
      return reply(req, 401, {
        error: "Admin sign-in required",
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !anonKey || !serviceKey) {
      return reply(req, 503, {
        error: "Supabase credentials not configured",
      });
    }

    const db = createClient(supabaseUrl, anonKey, {
      global: {
        headers: {
          Authorization: authorization,
        },
      },
    });

    const { data: authData, error: authError } =
      await db.auth.getUser();

    if (authError || !authData.user) {
      return reply(req, 401, {
        error: "Admin session expired",
      });
    }

    const adminCheck = await db.rpc("is_booking_admin");

    if (adminCheck.error || adminCheck.data !== true) {
      return reply(req, 403, {
        error: "Admin access required",
      });
    }

    const { offer_id, token } = await req.json();

    if (
      typeof offer_id !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(offer_id) ||
      typeof token !== "string" ||
      !/^[0-9a-f]{64}$/i.test(token)
    ) {
      return reply(req, 400, {
        error: "Invalid booking offer",
      });
    }

    const service = createClient(supabaseUrl, serviceKey);

    const { data: offer, error: offerError } = await service
      .from("geneius_booking_offers")
      .select(
        "id,enquiry_id,customer_token_hash,status,price_pence,deposit_pence,venue,start_time,end_time,contract_terms",
      )
      .eq("id", offer_id)
      .single();

    if (offerError || !offer || offer.status !== "sent") {
      return reply(req, 404, {
        error: "Booking offer not available",
      });
    }

    const digest = hex(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(token),
      ),
    );

    if (digest !== offer.customer_token_hash) {
      return reply(req, 403, {
        error: "Booking offer token mismatch",
      });
    }

    const { data: enquiry, error: enquiryError } = await service
      .from("agency_enquiries")
      .select("customer_name,customer_email,event_date,act_id")
      .eq("id", offer.enquiry_id)
      .single();

    if (enquiryError || !enquiry?.customer_email) {
      return reply(req, 400, {
        error: "Customer email address missing",
      });
    }

    const { data: act } = await service
      .from("acts")
      .select("name")
      .eq("id", enquiry.act_id)
      .maybeSingle();

    const resendKey = Deno.env.get("RESEND_API_KEY");
    const sender = "Genius Entertainment & Management <contact@geniusent.co.uk>";

    if (!resendKey) {
      return reply(req, 503, {
        error: "Resend email service not configured",
      });
    }

    const link =
      "https://www.geniusent.co.uk/booking-offer.html?token=" +
      token;

    const fee = Number(offer.price_pence || 0);
    const deposit = Number(offer.deposit_pence || 0);

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#252525;line-height:1.6">
        <h2 style="color:#a77b24">
          Geneius Entertainment &amp; Management
        </h2>
        <p>Hello ${escapeHtml(enquiry.customer_name || "there")},</p>
        <p>Thank you for your enquiry. Your booking offer is ready to review.</p>
        <p>
          <strong>Act:</strong> ${escapeHtml(act?.name || "To be confirmed")}<br>
          <strong>Date:</strong> ${escapeHtml(enquiry.event_date || "To be confirmed")}<br>
          <strong>Venue:</strong> ${escapeHtml(offer.venue || "To be confirmed")}<br>
          <strong>Performance fee:</strong> ${pounds(fee)}<br>
          <strong>Deposit:</strong> ${pounds(deposit)}<br>
          <strong>Balance:</strong> ${pounds(fee - deposit)}
        </p>
        <p>
          <a href="${link}"
             style="display:inline-block;background:#c89b3c;color:#111;padding:12px 20px;text-decoration:none;border-radius:6px">
            Review your offer &amp; contract
          </a>
        </p>
        <p>
          Please review the full terms and accept your offer using your private link.
          This email does not confirm your booking.
        </p>
        <p>Geneius Entertainment &amp; Management</p>
      </div>
    `;

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + resendKey,
        "Content-Type": "application/json",
        "Idempotency-Key": "geneius-offer-" + offer.id,
      },
      body: JSON.stringify({
        from: sender,
        to: [enquiry.customer_email],
        subject:
          "Your Geneius booking offer — " +
          (enquiry.event_date || "event"),
        html,
      }),
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      return reply(req, 502, {
        error:
          "Email provider rejected the request: " +
          (result.message || response.status),
      });
    }

    return reply(req, 200, {
      sent: true,
      email: enquiry.customer_email,
      message_id: result.id || null,
    });
  } catch (error) {
    console.error("send-offer-email error:", error);

    return reply(req, 500, {
      error: "Unable to send booking offer email",
    });
  }
});
