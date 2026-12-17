// Netlify Function: search-journalists (versione sicura)
// Path: netlify/functions/search-journalists.js
//
// Cosa fa:
// 1. verifica il login
// 2. permette la consultazione solo dopo aver generato un comunicato
// 3. controlla il settore sul server (niente testo libero nelle ricerche)
// 4. limita le ricerche al giorno e registra ogni consultazione
// 5. mostra email e telefono secondo il piano

const { createClient } = require('@supabase/supabase-js');

const ADMIN_EMAILS = ['sandramanzi@mediacomunikiamo.it', 'sandramanzi@outlook.it'];
const MAX_RICERCHE_GIORNO = 8;
const MAX_RISULTATI = 100;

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
    // 1. CHI SEI
    const authHeader = event.headers.authorization || event.headers.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) return risposta(401, { error: 'Accesso richiesto. Effettua il login.', code: 'non_autenticato' });

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE);
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    const user = authData && authData.user;
    if (authError || !user) {
      return risposta(401, { error: 'Sessione scaduta. Effettua di nuovo il login.', code: 'non_autenticato' });
    }

    // 2. SETTORE RICHIESTO (solo testo breve)
    let body;
    try {
      body = JSON.parse(event.body || '{}');
    } catch (e) {
      return risposta(400, { error: 'Richiesta non valida.' });
    }
    const richiesto = typeof body.sector === 'string' ? body.sector.trim().toLowerCase() : '';
    if (richiesto.length < 3 || richiesto.length > 40) {
      return risposta(400, { error: 'Settore non valido.' });
    }

    // 3. PIANO E PROVA (letti dal server)
    const { data: profile } = await supabase
      .from('profiles').select('plan, trial_end_date').eq('id', user.id).single();
    if (!profile) return risposta(403, { error: 'Profilo non trovato. Contatta l\'assistenza.' });

    const isAdmin = ADMIN_EMAILS.includes((user.email || '').toLowerCase());
    const plan = profile.plan || 'trial';

    if (!isAdmin) {
      if (plan === 'trial') {
        const fineProva = profile.trial_end_date ? new Date(profile.trial_end_date) : null;
        if (!fineProva || fineProva < new Date()) {
          return risposta(403, { error: 'La prova gratuita è scaduta. Scegli un piano per continuare.', code: 'trial_scaduto' });
        }
      }

      // 4. SOLO DOPO UN COMUNICATO GENERATO NELLE ULTIME 24 ORE
      const unGiornoFa = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { data: recenti } = await supabase
        .from('api_usage').select('id')
        .eq('user_id', user.id).eq('release_generated', true)
        .gte('created_at', unGiornoFa).limit(1);
      if (!recenti || recenti.length === 0) {
        return risposta(403, { error: 'I contatti dei giornalisti si consultano dopo aver generato un comunicato.', code: 'serve_comunicato' });
      }

      // 5. TETTO DI RICERCHE AL GIORNO
      const { count } = await supabase
        .from('api_usage').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).eq('function_name', 'search-journalists').gte('created_at', unGiornoFa);
      if ((count || 0) >= MAX_RICERCHE_GIORNO) {
        return risposta(429, { error: 'Hai raggiunto il limite di ricerche di oggi. Riprova domani.', code: 'limite_giornaliero' });
      }
    }

    // 6. SETTORE CONTROLLATO CONTRO I SETTORI REALI DEL DATABASE
    const { data: righeSettori, error: errSettori } = await supabase
      .from('journalists').select('sector').limit(2000);
    if (errSettori) throw new Error('Elenco settori: ' + errSettori.message);

    const settori = [...new Set((righeSettori || []).map(r => r.sector).filter(Boolean))];
    const esatti = settori.filter(s => s.toLowerCase() === richiesto);
    const corrispondenti = esatti.length ? esatti : settori.filter(s => s.toLowerCase().includes(richiesto));

    let risultati = [];
    if (corrispondenti.length > 0) {
      const { data: giornalisti, error: errRicerca } = await supabase
        .from('journalists').select('id, name, outlet, sector, email, phone')
        .in('sector', corrispondenti).order('outlet', { ascending: true }).limit(MAX_RISULTATI);
      if (errRicerca) throw new Error('Ricerca: ' + errRicerca.message);
      risultati = giornalisti || [];
    }

    // 7. CONTATTI VISIBILI SECONDO IL PIANO
    const mostraEmail = isAdmin || ['starter', 'professional', 'business'].includes(plan);
    const mostraTelefono = isAdmin || ['professional', 'business'].includes(plan);

    const results = risultati.map(j => ({
      id: j.id,
      name: j.name,
      outlet: j.outlet,
      sector: j.sector,
      email: mostraEmail ? j.email : null,
      phone: mostraTelefono ? j.phone : null,
      locked: !mostraEmail
    }));

    // 8. REGISTRA LA CONSULTAZIONE
    const { error: errLog } = await supabase.from('api_usage').insert({
      user_id: user.id,
      function_name: 'search-journalists',
      release_generated: false
    });
    if (errLog) console.error('Registro consultazione:', errLog.message);

    return risposta(200, {
      results,
      count: results.length,
      plan,
      truncated: results.length >= MAX_RISULTATI
    });

  } catch (error) {
    console.error('Function error:', error.message);
    return risposta(500, { error: 'Errore interno del server. Riprova.' });
  }
};
