const encoder = new TextEncoder();

async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
}

function cookie(request) {
  return request.headers.get('Cookie')?.match(/controle_session=([^;]+)/)?.[1];
}

async function getSetting(env, id) {
  const row = await env.DB.prepare('SELECT data FROM settings WHERE id=?').bind(id).first();
  return row ? JSON.parse(row.data) : [];
}

async function saveSetting(env, id, value) {
  await env.DB.prepare('INSERT INTO settings (id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
    .bind(id, JSON.stringify(value)).run();
}

async function saveSettingWithBackup(env, id, value) {
  if (id !== 5) {
    const current = await getSetting(env, id);
    const hasData = Array.isArray(current) ? current.length > 0 : current && typeof current === 'object' && Object.keys(current).length > 0;
    if (hasData) {
      const history = await getSetting(env, 5);
      const entries = Array.isArray(history) ? history : [];
      entries.push({ id, savedAt: new Date().toISOString(), data: current });
      await saveSetting(env, 5, entries.slice(-50));
    }
  }
  await saveSetting(env, id, value);
}

function intValue(value, fallback = 1) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function installmentCount(expense) {
  return Math.min(60, intValue(expense.installments, 1));
}

function installmentNumber(expense) {
  return Math.min(installmentCount(expense), intValue(expense.installment, 1));
}

function installmentAmount(expense) {
  return Math.max(0, Math.round(Number(expense.amount) * 100)) / 100;
}

function addMonth(value, anchorDay) {
  const date = new Date(`${value}T00:00:00Z`);
  const nextMonth = date.getUTCMonth() + 1;
  const nextYear = date.getUTCFullYear() + Math.floor(nextMonth / 12);
  const month = nextMonth % 12;
  const day = Math.min(intValue(anchorDay, date.getUTCDate()), 31);
  const lastDay = new Date(Date.UTC(nextYear, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(nextYear, month, Math.min(day, lastDay))).toISOString().slice(0, 10);
}

async function advanceExpenseAfterReminder(env, expense, dueDate) {
  if (installmentCount(expense) <= 1) return;
  const expenses = await getSetting(env, 3);
  let changed = false;
  const nextExpenses = expenses.map(currentExpense => {
    if (currentExpense.id !== expense.id || currentExpense.date !== dueDate || currentExpense.completed) {
      return currentExpense;
    }

    const total = installmentCount(currentExpense);
    const current = installmentNumber(currentExpense);
    const anchorDay = intValue(currentExpense.anchorDay, Number(String(currentExpense.date).slice(8, 10)));
    changed = true;
    if (current >= total) {
      return { ...currentExpense, installments: total, installment: current, anchorDay, completed: true };
    }

    return {
      ...currentExpense,
      installments: total,
      installment: current + 1,
      anchorDay,
      date: addMonth(currentExpense.date, anchorDay),
      completed: false
    };
  });

  if (changed) await saveSettingWithBackup(env, 3, nextExpenses);
}

async function sendDueReminders(env, requestedDate) {
  const today = requestedDate || new Date().toISOString().slice(0, 10);
  const items = await getSetting(env, 1);
  const expenses = await getSetting(env, 3);
  const due = [
    ...items.map(x => ({ ...x, type: 'receber', label: 'Receber' })),
    ...expenses
      .filter(x => !x.completed)
      .map(x => ({ ...x, type: 'pagar', label: 'Pagar', amount: installmentAmount(x) }))
  ].filter(x => x.date === today);
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  const failures = [];

  for (const x of due) {
    const key = `${x.type}:${x.id}:${today}`;
    try {
      const exists = await env.DB.prepare('SELECT reminder_key FROM reminder_sent WHERE reminder_key=?').bind(key).first();
      if (exists) {
        skipped++;
        continue;
      }

      const response = await fetch(env.REMINDER_RELAY_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-reminder-secret': env.REMINDER_SECRET || ''
        },
        body: JSON.stringify({
          type: x.type,
          action: x.label,
          client: String(x.name || '').trim(),
          amount: Number(x.amount),
          date: String(x.date).slice(0, 10),
          source: 'Controle',
          installment: x.type === 'pagar' ? installmentNumber(x) : undefined,
          installments: x.type === 'pagar' ? installmentCount(x) : undefined
        })
      });

      if (!response.ok) throw new Error(`relay_${response.status}`);
      await env.DB.prepare('INSERT INTO reminder_sent (reminder_key,sent_at) VALUES (?,?)')
        .bind(key, new Date().toISOString()).run();
      if (x.type === 'pagar') await advanceExpenseAfterReminder(env, x, today);
      sent++;
    } catch (error) {
      failed++;
      failures.push({ id: x.id, status: error?.message || 'send_failed' });
      console.error(`[REMINDER] falha isolada no item ${x.id}: ${error?.message || 'send_failed'}`);
    }
  }

  return { date: today, total: due.length, sent, skipped, failed, failures };
}

async function sendTestReminder(env) {
  const items = await getSetting(env, 1);
  const expenses = await getSetting(env, 3);
  const x = items[0]
    ? { ...items[0], type: 'receber', label: 'Receber' }
    : expenses[0]
      ? { ...expenses[0], type: 'pagar', label: 'Pagar', amount: installmentAmount(expenses[0]) }
      : { name: 'Exemplo de teste', amount: 1, date: new Date().toISOString().slice(0, 10), type: 'receber', label: 'Receber' };
  const payload = {
    type: x.type,
    action: x.label,
    client: String(x.name || 'Teste').trim(),
    amount: Number(x.amount),
    date: String(x.date).slice(0, 10),
    source: 'Controle - teste',
    installment: x.type === 'pagar' ? installmentNumber(x) : undefined,
    installments: x.type === 'pagar' ? installmentCount(x) : undefined
  };
  const response = await fetch(env.REMINDER_RELAY_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-reminder-secret': env.REMINDER_SECRET || '',
      'x-reminder-dry-run': 'true'
    },
    body: JSON.stringify(payload)
  });
  const text = await response.text();
  return {
    ok: response.ok,
    status: response.status,
    error: text || null,
    checks: {
      type: typeof payload.type === 'string' && ['receber', 'pagar'].includes(payload.type),
      client: typeof payload.client === 'string' && payload.client.length > 0,
      amount: typeof payload.amount === 'number' && Number.isFinite(payload.amount) && payload.amount > 0,
      date: payload.date.length === 10 && payload.date[4] === '-' && payload.date[7] === '-',
      action: payload.action === 'Receber' || payload.action === 'Pagar'
    }
  };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDueReminders(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const row = await env.DB.prepare('SELECT data FROM settings WHERE id=2').first();
    const stored = row?.data || await hash('123');
    if (!row) await env.DB.prepare('INSERT INTO settings (id,data) VALUES (2,?)').bind(stored).run();

    if (url.pathname === '/api/login' && request.method === 'POST') {
      const { password } = await request.json();
      if (await hash(password) !== stored) return new Response('Unauthorized', { status: 401 });
      return new Response('ok', { headers: { 'Set-Cookie': `controle_session=${stored}; HttpOnly; Secure; SameSite=Strict; Max-Age=86400` } });
    }
    if (url.pathname === '/api/session' && request.method === 'GET') {
      return cookie(request) === stored ? new Response('ok') : new Response('Unauthorized', { status: 401 });
    }
    if (url.pathname === '/api/test-reminder' && request.method === 'GET') {
      if (cookie(request) !== stored) return new Response('Unauthorized', { status: 401 });
      try {
        const x = await sendTestReminder(env);
        return Response.json({ ok: x.ok, test: true, dry_run: true, relay_status: x.status, relay_response: x.error, checks: x.checks });
      } catch (error) {
        return Response.json({ ok: false, test: true, dry_run: true, relay_error: error?.name || 'request_failed' }, { status: 502 });
      }
    }
    if (url.pathname === '/api/password' && request.method === 'PUT') {
      if (cookie(request) !== stored) return new Response('Unauthorized', { status: 401 });
      const { oldPassword, newPassword } = await request.json();
      if (await hash(oldPassword) !== stored || !newPassword) return new Response('Invalid', { status: 400 });
      const next = await hash(newPassword);
      await env.DB.prepare('UPDATE settings SET data=? WHERE id=2').bind(next).run();
      return new Response('ok');
    }
    if (url.pathname === '/api/items' || url.pathname === '/api/expenses') {
      if (cookie(request) !== stored) return new Response('Unauthorized', { status: 401 });
      const id = url.pathname === '/api/items' ? 1 : 3;
      const current = await getSetting(env, id);
      const records = Array.isArray(current) ? current : [];
      if (request.method === 'GET') return Response.json(records);
      if (request.method === 'PUT') {
        const next = await request.json();
        if (!Array.isArray(next)) return Response.json({ ok: false, error: 'invalid_records' }, { status: 400 });
        await saveSettingWithBackup(env, id, next);
        return Response.json({ ok: true });
      }
      if (request.method === 'POST') {
        const record = await request.json();
        if (!record || !record.id) return Response.json({ ok: false, error: 'invalid_record' }, { status: 400 });
        const next = [...records.filter(item => item.id !== record.id), record];
        await saveSettingWithBackup(env, id, next);
        return Response.json({ ok: true, data: record });
      }
      if (request.method === 'PATCH') {
        const body = await request.json();
        if (!body?.id || !body?.data) return Response.json({ ok: false, error: 'invalid_record' }, { status: 400 });
        const index = records.findIndex(item => item.id === body.id);
        if (index < 0) return Response.json({ ok: false, error: 'not_found' }, { status: 404 });
        const next = records.slice();
        next[index] = { ...body.data, id: body.id };
        await saveSettingWithBackup(env, id, next);
        return Response.json({ ok: true, data: next[index] });
      }
      if (request.method === 'DELETE') {
        const body = await request.json();
        if (!body?.id) return Response.json({ ok: false, error: 'invalid_record' }, { status: 400 });
        const next = records.filter(item => item.id !== body.id);
        if (next.length === records.length) return Response.json({ ok: false, error: 'not_found' }, { status: 404 });
        await saveSettingWithBackup(env, id, next);
        return Response.json({ ok: true });
      }
    }
    if (url.pathname === '/api/serasa') {
      if (cookie(request) !== stored) return new Response('Unauthorized', { status: 401 });
      if (request.method === 'GET') {
        const data = await getSetting(env, 4);
        return Response.json(Array.isArray(data) ? {} : data);
      }
      if (request.method === 'PUT') {
        const body = await request.json();
        const data = {
          score: body.score === null || body.score === '' ? null : Math.max(0, Math.min(1000, Number(body.score) || 0)),
          status: String(body.status || 'Não informado').slice(0, 40),
          totalDebts: Math.max(0, Number(body.totalDebts) || 0),
          openDebts: Math.max(0, Math.floor(Number(body.openDebts) || 0)),
          nextDue: /^\d{4}-\d{2}-\d{2}$/.test(String(body.nextDue || '')) ? String(body.nextDue) : '',
          notes: String(body.notes || '').slice(0, 2000),
          updatedAt: new Date().toISOString().slice(0, 10)
        };
        await saveSettingWithBackup(env, 4, data);
        return Response.json({ ok: true, data });
      }
    }
    return env.ASSETS.fetch(request);
  }
};
