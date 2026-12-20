// Supabase Edge Function: admin-users
// ניהול משתמשים למנהל מערכת בלבד: יצירה, עדכון, איפוס סיסמה, חסימה, שחרור, יציאה מכל המכשירים.
// מפתח ה-service role נשאר בשרת בלבד (משתנה סביבה אוטומטי של Supabase).
import { createClient } from 'npm:@supabase/supabase-js@2';

const USERNAME_DOMAIN = 'ecocity-users.example.com'; // חייב להיות זהה ל-config.js
const ROLES = ['admin', 'pm', 'viewer'];
const LANGS = ['he', 'ar', 'ru', 'zh', 'en', 'sw', 'hi'];

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

function tempPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);

  const url = Deno.env.get('SUPABASE_URL')!;
  let secret = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  try { secret = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default || secret; } catch { /* legacy key */ }
  const service = createClient(url, secret, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // מי קורא? רק מנהל מערכת פעיל
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const { data: who, error: whoErr } = await service.auth.getUser(token);
  if (whoErr || !who?.user) return json({ error: 'לא מחובר' }, 401);
  const { data: me } = await service.from('profiles').select('id, role, active').eq('id', who.user.id).single();
  if (!me || !me.active || me.role !== 'admin') return json({ error: 'אין הרשאה' }, 403);

  let body: Record<string, any>;
  try { body = await req.json(); } catch { return json({ error: 'בקשה לא תקינה' }, 400); }
  const action = String(body.action || '');
  const audit = (act: string, target: string, details: unknown) =>
    service.rpc('write_audit', { p_actor: me.id, p_action: act, p_type: 'user', p_target: target, p_details: details });

  try {
    if (action === 'create') {
      const username = String(body.username || '').trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,30}$/.test(username)) return json({ error: 'שם משתמש: 3–30 תווים, אותיות באנגלית, ספרות, נקודה או מקף' }, 400);
      const role = ROLES.includes(body.role) ? body.role : 'viewer';
      const language = LANGS.includes(body.language) ? body.language : 'he';
      const { data: exists } = await service.from('profiles').select('id').eq('username', username).maybeSingle();
      if (exists) return json({ error: 'שם המשתמש תפוס' }, 409);
      const password = tempPassword();
      const { data, error } = await service.auth.admin.createUser({
        email: `${username}@${USERNAME_DOMAIN}`,
        password,
        email_confirm: true,
        user_metadata: {
          username, role, language,
          full_name: String(body.full_name || ''),
          company: body.company || null,
          contact_email: body.contact_email || null,
          phone: body.phone || null,
        },
      });
      if (error) return json({ error: error.message }, 400);
      await audit('user.create', data.user.id, { username, role });
      return json({ id: data.user.id, username, temp_password: password });
    }

    const userId = String(body.user_id || '');
    if (!userId) return json({ error: 'חסר משתמש' }, 400);
    if (userId === me.id && ['block', 'update'].includes(action) && (action === 'block' || (body.role && body.role !== 'admin')))
      return json({ error: 'אי אפשר לחסום או להוריד הרשאה לעצמך' }, 400);

    if (action === 'update') {
      const patch: Record<string, unknown> = {};
      for (const k of ['full_name', 'company', 'contact_email', 'phone']) if (k in body) patch[k] = body[k] || (k === 'full_name' ? '' : null);
      if (body.role && ROLES.includes(body.role)) patch.role = body.role;
      if (body.language && LANGS.includes(body.language)) patch.language = body.language;
      const { error } = await service.from('profiles').update(patch).eq('id', userId);
      if (error) return json({ error: error.message }, 400);
      await audit('user.update', userId, patch);
      return json({ ok: true });
    }

    if (action === 'reset_password') {
      const password = tempPassword();
      const { error } = await service.auth.admin.updateUserById(userId, { password });
      if (error) return json({ error: error.message }, 400);
      await service.from('profiles').update({ must_change_password: true }).eq('id', userId);
      await service.rpc('admin_revoke_sessions', { p_user: userId });
      await audit('user.reset_password', userId, {});
      return json({ temp_password: password });
    }

    if (action === 'block') {
      const { error } = await service.auth.admin.updateUserById(userId, { ban_duration: '876000h' });
      if (error) return json({ error: error.message }, 400);
      await service.from('profiles').update({ active: false }).eq('id', userId);
      await service.rpc('admin_revoke_sessions', { p_user: userId });
      await audit('user.block', userId, {});
      return json({ ok: true });
    }

    if (action === 'unblock') {
      const { error } = await service.auth.admin.updateUserById(userId, { ban_duration: 'none' });
      if (error) return json({ error: error.message }, 400);
      await service.from('profiles').update({ active: true }).eq('id', userId);
      await audit('user.unblock', userId, {});
      return json({ ok: true });
    }

    if (action === 'signout_all') {
      await service.rpc('admin_revoke_sessions', { p_user: userId });
      await audit('user.signout_all', userId, {});
      return json({ ok: true });
    }

    return json({ error: 'פעולה לא מוכרת' }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
