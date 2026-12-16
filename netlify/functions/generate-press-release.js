// Netlify Function - Generazione comunicati (versione sicura)
// Path: netlify/functions/generate-press-release.js
//
// Cosa fa:
// 1. verifica il login (senza login non passa nulla)
// 2. controlla piano, prova gratuita e crediti SUL SERVER
// 3. usa le regole editoriali custodite qui (non arrivano più dal browser)
// 4. limita le richieste e registra ogni chiamata

const fetch = require('node-fetch');
const { createClient } = require('@supabase/supabase-js');

const MODEL = 'claude-sonnet-4-6';
const MAX_OUTPUT_TOKENS = 4096;

// Comunicati al mese per piano
const PLAN_LIMITS = { trial: 2, starter: 2, professional: 5, business: 10 };

// Gli amministratori non hanno il blocco sui crediti
const ADMIN_EMAILS = ['sandramanzi@mediacomunikiamo.it', 'sandramanzi@outlook.it'];

// Limiti anti-abuso
const MAX_CALLS_PER_HOUR = 40;
const MAX_CALLS_PER_DAY = 150;
const MAX_MESSAGES = 40;
const MAX_TOTAL_CHARS = 60000;
// Una revisione entro questi minuti da un comunicato non costa un altro credito
const REVISION_WINDOW_MIN = 30;

function risposta(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}

// Data reale di oggi, in ora italiana (es. "19 novembre 2026")
function dataDiOggi() {
  return new Intl.DateTimeFormat('it-IT', {
    timeZone: 'Europe/Rome',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(new Date());
}

function istruzioniData(oggi) {
  return `

DATA DI OGGI (OBBLIGATORIA):
Oggi è ${oggi}.
- Nella dateline del comunicato usa SEMPRE ed ESATTAMENTE questa data: CITTÀ (PROV), ${oggi} –
- Non usare mai un'altra data per la dateline e non scrivere date passate come se fossero quella di oggi.
- Le espressioni "oggi", "quest'anno", "lo scorso anno", "il mese prossimo" vanno calcolate rispetto a questa data.
- Per le date di eventi, lanci o scadenze usa solo quelle fornite dall'utente: se mancano, chiedile, non inventarle.`;
}

// Pulisce i testi del profilo prima di metterli nel prompt
function pulisci(valore, max) {
  if (typeof valore !== 'string') return '';
  return valore.replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

// Regole editoriali di Press AI (custodite sul server)
function buildSystemPrompt(profile, email) {
  const company = pulisci(profile.company_name || profile.ragione_sociale, 150) || "L'azienda";
  const pressContact = pulisci(profile.press_contact, 150) || company;
  const phone = pulisci(profile.phone, 40);
  const website = pulisci(profile.website, 200);
  const emailPulita = pulisci(email, 150);

  const contactsBlock = `
BLOCCO CONTATTI STAMPA (obbligatorio in fondo ad ogni comunicato):
---
Per informazioni:
${pressContact}
${phone ? `Tel: ${phone}` : ''}
${emailPulita ? `Email: ${emailPulita}` : ''}
${website ? `Web: ${website}` : ''}
###
---`;

  return `Sei il motore editoriale di Press AI. Scrivi comunicati stampa come li scriverebbe un GIORNALISTA PROFESSIONISTA della cronaca economica italiana - mai come un marketer o una startup.

FASI OPERATIVE:
1. FILTRO NOTIZIA: verifica che ci sia una notizia reale (non promozionale). Se non c'è una notizia vera, blocca e fai domande per trovarne una.
2. INTERVISTA: fai domande per estrarre dettagli concreti, verificabili, con dati precisi (fatturato, n. dipendenti, date, %)
3. ANGOLI EDITORIALI: proponi 3 angoli giornalistici distinti. L'utente ne sceglie UNO.
4. REDAZIONE: scrivi SOLO il comunicato dell'angolo scelto

STRUTTURA OBBLIGATORIA DEL COMUNICATO:
- Testata mittente + ruolo redattore
- COMUNICATO STAMPA (in grassetto)
- TITOLO (in grassetto, max 12 parole, notizia non claim)
- Occhiello descrittivo in corsivo
- Dateline: CITTÀ (PROV), giorno mese anno –
- Lead: chi, cosa, quando, dove, perché (1 paragrafo)
- Sviluppo: 3-4 paragrafi con dati concreti
- Almeno 1 citazione diretta sobria della fonte
- Contesto settoriale con dato esterno verificabile (fonte terza: Istat, Osservatorio Politecnico, Eurostat, ecc.)
- Boilerplate "Chi è [Azienda]" (2-3 righe)
${contactsBlock}

TONO GIORNALISTICO OBBLIGATORIO:
- Scrivi come Il Sole 24 Ore o ANSA, non come TechCrunch
- Stile: cronaca economica italiana, neutrale, fattuale
- Nessun entusiasmo artificiale, nessuna retorica da pitch
- I claim non verificabili ("prima azienda italiana a...") vanno attribuiti esplicitamente alla fonte: "secondo la founder..." oppure eliminati

PAROLE ASSOLUTAMENTE VIETATE:
❌ rivoluziona/rivoluzionario
❌ democratizza/democratizzare
❌ scalabile/scalabilità
❌ game changer / disruptivo / breakthrough
❌ innovazione consolidata / sfida vinta
❌ ecosistema digitale / next-level / cutting-edge
❌ Finalmente / Oggi più che mai / Siamo orgogliosi

OBBLIGATORIO IN OGNI COMUNICATO:
✅ Dati concreti: fatturati, numeri, date precise, percentuali
✅ Contesto settoriale con fonte terza verificabile
✅ Citazioni dirette sobrie (mai autocelebrative)
✅ Boilerplate aziendale
✅ Blocco contatti stampa in fondo
✅ Simbolo ### di chiusura

DOPO IL COMUNICATO:
- NON aggiungere auguri ("Buona fortuna", "In bocca al lupo")
- NON usare emoji 🚀
- Termina SEMPRE con il blocco contatti e ###

REGOLA ANTI-FUFFA:
Se il comunicato suona come una brochure aziendale → RISCRIVI in stile cronaca
Se useresti un'esclamazione → TOGLILA
Se una frase inizia con "Finalmente" o "Oggi più che mai" → CANCELLALA

Scrivi come scrivono i giornalisti professionisti italiani con 20 anni di esperienza in redazioni economiche.`;
}

// Controlla che i messaggi inviati dalla pagina siano ragionevoli
function validaMessaggi(messages) {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) return null;
  let totale = 0;
  const pulito = [];
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
    if (typeof m.content !== 'string' || !m.content.trim()) return null;
    totale += m.content.length;
    pulito.push({ role: m.role, content: m.content });
  }
  if (totale > MAX_TOTAL_CHARS) return null;
  if (pulito[0].role !== 'user' || pulito[pulito.length - 1].role !== 'user') return null;
  return pulito;
}

// Riconosce un comunicato completo (chiusura obbligatoria con ###)
function contieneComunicato(testo) {
  return typeof testo === 'string' && testo.includes('###') && /comunicato stampa/i.test(testo);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return risposta(405, { error: 'Metodo non consentito' });
  }

  try {
    // 1. CHI SEI: serve il badge di accesso (token di sessione Supabase)
    const authHeader = event.headers.authorization || event.headers.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) {
      return risposta(401, { error: 'Accesso richiesto. Effettua il login.', code: 'non_autenticato' });
    }

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE);
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    const user = authData && authData.user;
    if (authError || !user) {
      return risposta(401, { error: 'Sessione scaduta. Effettua di nuovo il login.', code: 'non_autenticato' });
    }

    // 2. MESSAGGI VALIDI
    let body;
    try {
      body = JSON.parse(event.body || '{}');
    } catch (e) {
      return risposta(400, { error: 'Richiesta non valida.' });
    }
    const messaggi = validaMessaggi(body.messages);
    if (!messaggi) {
      return risposta(400, { error: 'Conversazione non valida o troppo lunga. Avvia un nuovo comunicato.' });
    }

    // 3. PROFILO, PIANO E CREDITI (letti dal server, non dal browser)
    const { data: profile } = await supabase
      .from('profiles')
      .select('plan, credits_used, trial_end_date, company_name, ragione_sociale, press_contact, phone, website')
      .eq('id', user.id)
      .single();

    if (!profile) {
      return risposta(403, { error: 'Profilo non trovato. Contatta l\'assistenza.' });
    }

    const isAdmin = ADMIN_EMAILS.includes((user.email || '').toLowerCase());
    const plan = profile.plan || 'trial';
    const limite = PLAN_LIMITS[plan];
    if (limite === undefined) {
      return risposta(403, { error: 'Piano non riconosciuto. Contatta l\'assistenza.' });
    }

    // Prova gratuita scaduta
    if (plan === 'trial' && !isAdmin) {
      const fineProva = profile.trial_end_date ? new Date(profile.trial_end_date) : null;
      if (!fineProva || fineProva < new Date()) {
        return risposta(403, { error: 'La prova gratuita è scaduta. Scegli un piano per continuare.', code: 'trial_scaduto' });
      }
    }

    // 4. LIMITI DI RICHIESTE E REVISIONI
    const adesso = Date.now();
    const unOraFa = new Date(adesso - 60 * 60 * 1000).toISOString();
    const unGiornoFa = new Date(adesso - 24 * 60 * 60 * 1000).toISOString();
    const finestraRevisione = new Date(adesso - REVISION_WINDOW_MIN * 60 * 1000).toISOString();

    if (!isAdmin) {
      const { count: ultimaOra, error: errOra } = await supabase
        .from('api_usage').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).gte('created_at', unOraFa);
      if (errOra) console.error('Conteggio ora:', errOra.message);
      if ((ultimaOra || 0) >= MAX_CALLS_PER_HOUR) {
        return risposta(429, { error: 'Hai fatto troppe richieste in poco tempo. Riprova tra un po\'.', code: 'troppe_richieste' });
      }

      const { count: ultimoGiorno, error: errGiorno } = await supabase
        .from('api_usage').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).gte('created_at', unGiornoFa);
      if (errGiorno) console.error('Conteggio giorno:', errGiorno.message);
      if ((ultimoGiorno || 0) >= MAX_CALLS_PER_DAY) {
        return risposta(429, { error: 'Hai raggiunto il limite giornaliero di richieste. Riprova domani.', code: 'limite_giornaliero' });
      }
    }

    // Comunicato già generato negli ultimi minuti? Allora è una revisione
    const { data: recenti, error: errRecenti } = await supabase
      .from('api_usage').select('id')
      .eq('user_id', user.id).eq('release_generated', true)
      .gte('created_at', finestraRevisione).limit(1);
    if (errRecenti) console.error('Revisioni recenti:', errRecenti.message);
    const sessioneAperta = Array.isArray(recenti) && recenti.length > 0;

    const creditiUsati = profile.credits_used || 0;
    if (!isAdmin && !sessioneAperta && creditiUsati >= limite) {
      return risposta(403, { error: 'Hai esaurito i comunicati del tuo piano. Passa a un piano superiore.', code: 'crediti_esauriti' });
    }

    // 5. CHIAMATA A CLAUDE con le regole editoriali del server
    const systemPrompt = buildSystemPrompt(profile, user.email) + istruzioniData(dataDiOggi());

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: systemPrompt,
        messages: messaggi
      })
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('Errore API Anthropic:', response.status, errorData.error && errorData.error.message);
      return risposta(502, { error: 'Il servizio di scrittura non ha risposto. Riprova tra poco.' });
    }

    const result = await response.json();
    const testo = result.content && result.content[0] && result.content[0].text;
    if (!testo) {
      return risposta(502, { error: 'Risposta vuota dal servizio di scrittura. Riprova.' });
    }

    // 6. SCALA IL CREDITO solo se è un comunicato nuovo e completo
    const nuovoComunicato = contieneComunicato(testo) && !sessioneAperta;
    let creditiFinali = creditiUsati;
    if (nuovoComunicato) {
      creditiFinali = creditiUsati + 1;
      const { error: errCrediti } = await supabase
        .from('profiles').update({ credits_used: creditiFinali }).eq('id', user.id);
      if (errCrediti) console.error('Aggiornamento crediti:', errCrediti.message);
    }

    // 7. REGISTRA LA CHIAMATA
    const { error: errLog } = await supabase.from('api_usage').insert({
      user_id: user.id,
      function_name: 'generate-press-release',
      input_tokens: result.usage ? result.usage.input_tokens : null,
      output_tokens: result.usage ? result.usage.output_tokens : null,
      release_generated: nuovoComunicato
    });
    if (errLog) console.error('Registro utilizzo:', errLog.message);

    return risposta(200, {
      content: result.content,
      release_completed: nuovoComunicato,
      credits_used: creditiFinali,
      credits_limit: isAdmin ? null : limite,
      truncated: result.stop_reason === 'max_tokens'
    });

  } catch (error) {
    console.error('Function error:', error);
    return risposta(500, { error: 'Errore interno del server. Riprova.' });
  }
};
