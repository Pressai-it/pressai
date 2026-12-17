// Netlify Function: stripe-webhook (versione sicura)
// Path: netlify/functions/stripe-webhook.js
//
// Cosa fa:
// 1. verifica che il messaggio arrivi davvero da Stripe (firma)
// 2. dopo il pagamento attiva il piano in "profiles"
// 3. al rinnovo mensile azzera i crediti
// 4. alla disdetta riporta l'account in "prova scaduta"
// Non crea mai utenti da solo.

const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const PIANI_VALIDI = ['starter', 'professional', 'business'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function risposta(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}

// Riconosce il piano dal pagamento (importo prima delle tasse e degli sconti)
function pianoDaSessione(session) {
  const daMetadata = session.metadata && session.metadata.plan;
  if (daMetadata && PIANI_VALIDI.includes(daMetadata)) return daMetadata;

  const centesimi = session.amount_subtotal != null ? session.amount_subtotal : (session.amount_total || 0);
  const euro = centesimi / 100;
  if (euro >= 399) return 'business';
  if (euro >= 249) return 'professional';
  if (euro >= 149) return 'starter';
  return null;
}

// Trova l'account: prima per identificativo, poi per email, poi per cliente Stripe
async function trovaProfilo(supabase, { userId, email, customerId }) {
  if (userId && UUID_RE.test(userId)) {
    const { data, error } = await supabase
      .from('profiles').select('id, email, plan').eq('id', userId).maybeSingle();
    if (error) throw new Error('Ricerca per id: ' + error.message);
    if (data) return data;
  }
  if (email) {
    const { data, error } = await supabase
      .from('profiles').select('id, email, plan').eq('email', email.toLowerCase()).maybeSingle();
    if (error) throw new Error('Ricerca per email: ' + error.message);
    if (data) return data;
  }
  if (customerId) {
    const { data, error } = await supabase
      .from('profiles').select('id, email, plan').eq('stripe_customer_id', customerId).maybeSingle();
    if (error) throw new Error('Ricerca per cliente Stripe: ' + error.message);
    if (data) return data;
  }
  return null;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return risposta(405, { error: 'Metodo non consentito' });
  }

  const segretoFirma = process.env.STRIPE_WEBHOOK_SECRET;
  const chiaveStripe = process.env.STRIPE_SECRET_KEY;
  if (!segretoFirma || !chiaveStripe) {
    console.error('Mancano STRIPE_WEBHOOK_SECRET o STRIPE_SECRET_KEY nelle variabili di Netlify');
    return risposta(500, { error: 'Configurazione mancante' });
  }

  // 1. VERIFICA DELLA FIRMA
  const firma = event.headers['stripe-signature'] || event.headers['Stripe-Signature'];
  const corpo = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : event.body;

  const stripe = new Stripe(chiaveStripe);
  let evento;
  try {
    evento = stripe.webhooks.constructEvent(corpo, firma, segretoFirma);
  } catch (e) {
    console.error('Firma Stripe non valida:', e.message);
    return risposta(400, { error: 'Firma non valida' });
  }

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE);

  try {
    // 2. PAGAMENTO COMPLETATO: attiva il piano
    if (evento.type === 'checkout.session.completed') {
      const s = evento.data.object;

      if (s.mode !== 'subscription' || s.payment_status !== 'paid') {
        console.log('Checkout ignorato (non è un abbonamento pagato):', s.id);
        return risposta(200, { received: true, ignored: true });
      }

      const piano = pianoDaSessione(s);
      if (!piano) {
        console.error('Importo non riconosciuto per il checkout', s.id, s.amount_total);
        return risposta(500, { error: 'Piano non riconosciuto' });
      }

      const email = (s.customer_details && s.customer_details.email) || s.customer_email || '';
      const profilo = await trovaProfilo(supabase, {
        userId: s.client_reference_id,
        email,
        customerId: s.customer
      });

      if (!profilo) {
        // Non creiamo utenti da soli: lo segnaliamo come consegna non riuscita
        console.error('Pagamento senza account corrispondente:', s.id, email);
        return risposta(500, { error: 'Account non trovato per questo pagamento' });
      }

      const aggiornamento = {
        plan: piano,
        stripe_customer_id: s.customer,
        credits_used: 0
      };
      if (!profilo.email && email) aggiornamento.email = email.toLowerCase();

      const { error } = await supabase.from('profiles').update(aggiornamento).eq('id', profilo.id);
      if (error) throw new Error('Aggiornamento piano: ' + error.message);

      console.log('Piano attivato:', profilo.id, piano);
      return risposta(200, { received: true, plan: piano });
    }

    // 3. RINNOVO MENSILE: azzera i crediti
    if (evento.type === 'invoice.paid') {
      const f = evento.data.object;
      if (f.billing_reason !== 'subscription_cycle') {
        return risposta(200, { received: true, ignored: true });
      }
      const { data, error } = await supabase
        .from('profiles').update({ credits_used: 0 })
        .eq('stripe_customer_id', f.customer).select('id');
      if (error) throw new Error('Reset crediti: ' + error.message);
      if (!data || data.length === 0) console.error('Rinnovo senza account:', f.id, f.customer);
      return risposta(200, { received: true });
    }

    // 4. DISDETTA: riporta in "prova scaduta" se non restano abbonamenti attivi
    if (evento.type === 'customer.subscription.deleted') {
      const sub = evento.data.object;
      const attivi = await stripe.subscriptions.list({ customer: sub.customer, status: 'active', limit: 1 });
      if (attivi.data.length > 0) {
        console.log('Disdetta ignorata: il cliente ha un altro abbonamento attivo', sub.customer);
        return risposta(200, { received: true, ignored: true });
      }
      const { error } = await supabase
        .from('profiles').update({ plan: 'trial', trial_end_date: new Date().toISOString() })
        .eq('stripe_customer_id', sub.customer);
      if (error) throw new Error('Disdetta: ' + error.message);
      return risposta(200, { received: true });
    }

    console.log('Evento non gestito:', evento.type);
    return risposta(200, { received: true, ignored: true });

  } catch (error) {
    console.error('Errore webhook:', error.message);
    return risposta(500, { error: 'Errore interno' });
  }
};
