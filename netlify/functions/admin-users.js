// Netlify Function: admin-users (versione sicura)
// Path: netlify/functions/admin-users.js
//
// Dietro il pannello admin. Fonte unica dei dati: tabella "profiles".

const { createClient } = require('@supabase/supabase-js');

// Chi può usare il pannello (il passaggio alla nuova email avviene qui)
const ADMIN_EMAILS = ['sandramanzi@mediacomunikiamo.it', 'sandramanzi@outlook.it'];
const PIANI_VALIDI = ['trial', 'starter', 'professional', 'business'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GIORNI_PROVA = 7;

function risposta(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return risposta(405, { error: 'Metodo non consentito' });
  }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE);

    // 1. SOLO GLI ADMIN: controllo sul server
    const authHeader = event.headers.authorization || event.headers.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) return risposta(403, { error: 'Accesso negato' });

    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    const admin = authData && authData.user;
    if (authError || !admin || !ADMIN_EMAILS.includes((admin.email || '').toLowerCase())) {
      return risposta(403, { error: 'Accesso negato' });
    }

    let body;
    try {
      body = JSON.parse(event.body || '{}');
    } catch (e) {
      return risposta(400, { error: 'Richiesta non valida' });
    }
    const { action, targetUserId } = body;

    // 2. REGISTRO DELLE AZIONI (chi, cosa, quando, da dove)
    const { error: errAudit } = await supabase.from('admin_audit_log').insert({
      admin_id: admin.id,
      action: String(action || 'unknown').slice(0, 60),
      target_user_id: targetUserId && UUID_RE.test(targetUserId) ? targetUserId : null,
      performed_at: new Date().toISOString(),
      ip: String(event.headers['x-forwarded-for'] || 'unknown').slice(0, 100)
    });
    if (errAudit) console.error('Registro azioni non salvato:', errAudit.message);

    // ELENCO CLIENTI (con pagine)
    if (action === 'list_users') {
      const limit = Math.min(Math.max(parseInt(body.limit, 10) || 100, 1), 200);
      const page = Math.max(parseInt(body.page, 10) || 1, 1);
      const da = (page - 1) * limit;

      const { data, error, count } = await supabase
        .from('profiles')
        .select('id, email, company_name, ragione_sociale, plan, credits_used, trial_end_date, city, p_iva, created_at', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(da, da + limit - 1);
      if (error) throw new Error('Elenco clienti: ' + error.message);

      const users = (data || []).map(u => ({
        id: u.id,
        email: u.email || '',
        ragione_sociale: u.ragione_sociale || u.company_name || '',
        plan: u.plan || 'trial',
        credits_used: u.credits_used || 0,
        trial_end_date: u.trial_end_date,
        city: u.city || '',
        created_at: u.created_at
      }));
      return risposta(200, { users, count: count || users.length, page, limit });
    }

    // SCHEDA DI UN CLIENTE
    if (action === 'get_user_detail') {
      if (!targetUserId || !UUID_RE.test(targetUserId)) {
        return risposta(400, { error: 'Cliente non valido' });
      }
      const { data: profile, error: errProfilo } = await supabase
        .from('profiles')
        .select('id, email, company_name, ragione_sociale, phone, website, press_contact, p_iva, pec, indirizzo, city, provincia, cap, plan, credits_used, trial_end_date, created_at')
        .eq('id', targetUserId).maybeSingle();
      if (errProfilo) throw new Error('Scheda cliente: ' + errProfilo.message);
      if (!profile) return risposta(404, { error: 'Cliente non trovato' });

      const { data: releases } = await supabase
        .from('press_releases').select('id, title, created_at, status')
        .eq('user_id', targetUserId).order('created_at', { ascending: false }).limit(100);
      const { data: clippings } = await supabase
        .from('press_clippings').select('id, title, url, source, snippet, found_at')
        .eq('user_id', targetUserId).order('found_at', { ascending: false }).limit(20);

      // Consumi AI degli ultimi 30 giorni
      const trentaGiorniFa = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const { data: consumi } = await supabase
        .from('api_usage').select('input_tokens, output_tokens')
        .eq('user_id', targetUserId).gte('created_at', trentaGiorniFa).limit(5000);
      const usage = (consumi || []).reduce((tot, r) => ({
        calls: tot.calls + 1,
        input_tokens: tot.input_tokens + (r.input_tokens || 0),
        output_tokens: tot.output_tokens + (r.output_tokens || 0)
      }), { calls: 0, input_tokens: 0, output_tokens: 0 });

      return risposta(200, {
        profile,
        email: profile.email || '',
        releases: releases || [],
        clippings: clippings || [],
        usage
      });
    }

    // CAMBIO PIANO
    if (action === 'change_plan') {
      if (!targetUserId || !UUID_RE.test(targetUserId)) {
        return risposta(400, { error: 'Cliente non valido' });
      }
      if (!PIANI_VALIDI.includes(body.newPlan)) {
        return risposta(400, { error: 'Piano non valido' });
      }
      const { error } = await supabase.from('profiles').update({ plan: body.newPlan }).eq('id', targetUserId);
      if (error) throw new Error('Cambio piano: ' + error.message);
      return risposta(200, { success: true });
    }

    // RESET PROVA GRATUITA
    if (action === 'reset_trial') {
      if (!targetUserId || !UUID_RE.test(targetUserId)) {
        return risposta(400, { error: 'Cliente non valido' });
      }
      const fineProva = new Date(Date.now() + GIORNI_PROVA * 24 * 60 * 60 * 1000).toISOString();
      const { error } = await supabase.from('profiles')
        .update({ trial_end_date: fineProva, credits_used: 0 }).eq('id', targetUserId);
      if (error) throw new Error('Reset prova: ' + error.message);
      return risposta(200, { success: true });
    }

    // REGISTRO AZIONI ADMIN (ultime 100)
    if (action === 'audit_log') {
      const { data: righe, error } = await supabase
        .from('admin_audit_log').select('performed_at, action, admin_id, target_user_id, ip')
        .order('performed_at', { ascending: false }).limit(100);
      if (error) throw new Error('Registro azioni: ' + error.message);

      const ids = [...new Set((righe || []).flatMap(r => [r.admin_id, r.target_user_id]).filter(Boolean))];
      const email = {};
      if (ids.length) {
        const { data: profili } = await supabase.from('profiles').select('id, email').in('id', ids);
        (profili || []).forEach(p => { email[p.id] = p.email; });
      }
      const entries = (righe || []).map(r => ({
        performed_at: r.performed_at,
        action: r.action,
        admin: email[r.admin_id] || r.admin_id,
        target: r.target_user_id ? (email[r.target_user_id] || r.target_user_id) : '',
        ip: r.ip
      }));
      return risposta(200, { entries });
    }

    return risposta(400, { error: 'Azione non riconosciuta' });

  } catch (error) {
    console.error('Admin error:', error.message);
    return risposta(500, { error: 'Errore interno del server' });
  }
};
