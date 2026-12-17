// Netlify Function: register-user (versione sicura)
// Path: netlify/functions/register-user.js
//
// Registra l'utente e salva i dati in "profiles".
// Piano, crediti e fine prova li decide solo il server.

const { createClient } = require('@supabase/supabase-js');

const MAX_REGISTRAZIONI_ORA = 15;
const GIORNI_PROVA = 7;

function risposta(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}

function testo(valore, max) {
  if (typeof valore !== 'string') return '';
  return valore.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function emailValida(e) {
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
}

// Controllo ufficiale della Partita IVA italiana (11 cifre)
function pivaValida(piva) {
  if (!/^[0-9]{11}$/.test(piva)) return false;
  let somma = 0;
  for (let i = 0; i < 11; i++) {
    let n = parseInt(piva[i], 10);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    somma += n;
  }
  return somma % 10 === 0;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return risposta(405, { error: 'Metodo non consentito' });
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch (e) {
    return risposta(400, { error: 'Richiesta non valida.' });
  }

  // 1. DATI RICEVUTI, PULITI
  const email = testo(body.email, 254).toLowerCase();
  const password = typeof body.password === 'string' ? body.password : '';
  const company_name = testo(body.company_name, 150);
  const phone = testo(body.phone, 40);
  const website = testo(body.website, 200);
  const press_contact = testo(body.press_contact, 150) || company_name;
  const p_iva = testo(body.p_iva, 20).replace(/^IT/i, '').replace(/\s/g, '');
  const pec = testo(body.pec, 254).toLowerCase();
  const ragione_sociale = testo(body.ragione_sociale, 200);
  const indirizzo = testo(body.indirizzo, 200);
  const city = testo(body.city, 100);
  const provincia = testo(body.provincia, 2).toUpperCase();
  const cap = testo(body.cap, 5);

  // 2. CONTROLLI
  if (!company_name || !email || !phone || !password) {
    return risposta(400, { error: 'Compila tutti i campi obbligatori: azienda, email, telefono e password.' });
  }
  if (!emailValida(email)) {
    return risposta(400, { error: 'Indirizzo email non valido.' });
  }
  if (password.length < 8 || password.length > 72) {
    return risposta(400, { error: 'La password deve avere da 8 a 72 caratteri.' });
  }
  if (p_iva && !pivaValida(p_iva)) {
    return risposta(400, { error: 'Partita IVA non valida. Inserisci le 11 cifre senza prefisso IT.' });
  }
  if (pec && !emailValida(pec)) {
    return risposta(400, { error: 'PEC non valida.' });
  }
  if (provincia && !/^[A-Z]{2}$/.test(provincia)) {
    return risposta(400, { error: 'La provincia deve essere di 2 lettere (es. MI).' });
  }
  if (cap && !/^[0-9]{5}$/.test(cap)) {
    return risposta(400, { error: 'Il CAP deve essere di 5 cifre.' });
  }

  try {
    const supabaseAdmin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE);
    const supabaseAnon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);

    // 3. LIMITE ANTI-ABUSO: troppe registrazioni nell'ultima ora
    const unOraFa = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count, error: errConteggio } = await supabaseAdmin
      .from('profiles').select('id', { count: 'exact', head: true }).gte('created_at', unOraFa);
    if (errConteggio) console.error('Conteggio registrazioni:', errConteggio.message);
    if ((count || 0) >= MAX_REGISTRAZIONI_ORA) {
      return risposta(429, { error: 'Troppe registrazioni in questo momento. Riprova tra un po\'.' });
    }

    // 4. CREA L'UTENTE (nei suoi dati non mettiamo piano né crediti)
    const { data: signUpData, error: signUpError } = await supabaseAnon.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: 'https://app.pressai.it',
        data: { company_name }
      }
    });

    if (signUpError) {
      console.error('Errore registrazione:', signUpError.message);
      if (/already|registered|exists/i.test(signUpError.message)) {
        return risposta(400, { error: 'Questa email è già registrata. Accedi oppure usa "Hai dimenticato la password?".' });
      }
      return risposta(400, { error: 'Registrazione non riuscita. Controlla i dati e riprova.' });
    }

    const utente = signUpData && signUpData.user;
    if (!utente || !utente.id) {
      return risposta(400, { error: 'Registrazione non riuscita. Riprova.' });
    }

    // Se l'email esiste già, Supabase restituisce un utente "finto" senza identità
    if (Array.isArray(utente.identities) && utente.identities.length === 0) {
      return risposta(400, { error: 'Questa email è già registrata. Accedi oppure usa "Hai dimenticato la password?".' });
    }

    // 5. SALVA IL PROFILO: piano e prova decisi dal server
    const fineProva = new Date(Date.now() + GIORNI_PROVA * 24 * 60 * 60 * 1000).toISOString();
    const { error: errProfilo } = await supabaseAdmin.from('profiles').upsert({
      id: utente.id,
      email,
      company_name,
      ragione_sociale,
      phone,
      website,
      press_contact,
      p_iva,
      pec,
      indirizzo,
      city,
      provincia,
      cap,
      plan: 'trial',
      credits_used: 0,
      trial_end_date: fineProva,
      created_at: new Date().toISOString()
    });

    if (errProfilo) {
      // Il profilo non è stato salvato: togliamo l'utente per non lasciare account a metà
      console.error('Errore salvataggio profilo:', errProfilo.message);
      const { error: errRimozione } = await supabaseAdmin.auth.admin.deleteUser(utente.id);
      if (errRimozione) console.error('Rimozione utente fallita:', errRimozione.message);
      return risposta(500, { error: 'Registrazione non completata. Riprova tra poco.' });
    }

    return risposta(200, { success: true });

  } catch (error) {
    console.error('Register error:', error);
    return risposta(500, { error: 'Errore interno del server. Riprova.' });
  }
};
