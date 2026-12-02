import fs from 'fs';
import path from 'path';
import pool from './connection';
import { initPool } from './connection';

const readSchemaFile = () => {
  const primaryPath = path.join(__dirname, 'schema.sql');
  if (fs.existsSync(primaryPath)) {
    return fs.readFileSync(primaryPath, 'utf-8');
  }

  const fallbackPath = path.join(process.cwd(), 'src', 'database', 'schema.sql');
  if (fs.existsSync(fallbackPath)) {
    return fs.readFileSync(fallbackPath, 'utf-8');
  }

  throw new Error('schema.sql not found. Ensure it exists in src/database.');
};

// Executar migrações pendentes automaticamente
const runPendingMigrations = async () => {
  // Migração: plan_activated_at, subscription_status, stripe IDs e tabela payment_history
  try {
    await pool.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_activated_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_expires_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status VARCHAR(50) DEFAULT 'free';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(100);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id VARCHAR(100);
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS payment_history (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        plan_id VARCHAR(50) NOT NULL,
        amount DECIMAL(10,2),
        currency VARCHAR(10) DEFAULT 'USD',
        billing_cycle VARCHAR(20),
        payment_method VARCHAR(50),
        payment_provider VARCHAR(50),
        card_brand VARCHAR(30),
        card_last4 VARCHAR(10),
        stripe_subscription_id VARCHAR(100),
        status VARCHAR(50) DEFAULT 'completed',
        provider_transaction_id VARCHAR(255),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_payment_history_user_id ON payment_history(user_id);
      CREATE INDEX IF NOT EXISTS idx_payment_history_created_at ON payment_history(created_at DESC);
    `);
    console.log('[DB] plan_activated_at, subscription_status, stripe IDs e payment_history prontos');
  } catch (error: any) {
    console.warn('[DB] Migration plan_activated_at/payment_history warning:', error.message);
  }

  // Migração: adicionar colunas de cartão e subscription ao payment_history (se já existir)
  try {
    await pool.query(`
      ALTER TABLE payment_history ADD COLUMN IF NOT EXISTS card_brand VARCHAR(30);
      ALTER TABLE payment_history ADD COLUMN IF NOT EXISTS card_last4 VARCHAR(10);
      ALTER TABLE payment_history ADD COLUMN IF NOT EXISTS stripe_subscription_id VARCHAR(100);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id VARCHAR(100);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id VARCHAR(100);
    `);
    console.log('[DB] card_brand, card_last4, stripe IDs adicionados');
  } catch (error: any) {
    console.warn('[DB] Migration card/stripe IDs warning:', error.message);
  }

  // Migração: Deduplicar payment_history e adicionar índice único em provider_transaction_id
  try {
    await pool.query(`
      DO $$
      BEGIN
        -- Remove duplicate payment_history rows keeping only the oldest per (user_id, stripe_subscription_id, status)
        -- This fixes existing duplicates caused by both /sync-subscription and checkout.session.completed webhook running simultaneously
        DELETE FROM payment_history ph1
        USING payment_history ph2
        WHERE ph1.user_id = ph2.user_id
          AND ph1.stripe_subscription_id = ph2.stripe_subscription_id
          AND ph1.stripe_subscription_id IS NOT NULL
          AND ph1.status = ph2.status
          AND ph1.status = 'completed'
          AND ph1.created_at > ph2.created_at;

        -- Add unique index on provider_transaction_id (non-NULL only) to prevent future duplicates at DB level
        CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_history_provider_tx_id
          ON payment_history (provider_transaction_id)
          WHERE provider_transaction_id IS NOT NULL;
      EXCEPTION
        WHEN others THEN
          RAISE NOTICE 'payment_history dedup migration: %', SQLERRM;
      END $$;
    `);
    console.log('[DB] payment_history deduplication and unique index applied');
  } catch (error: any) {
    console.warn('[DB] Migration payment_history dedup warning:', error.message);
  }

  try {
    // Migração: Atualizar CHECK constraint da tabela channels para incluir email e website
    await pool.query(`
      DO $$
      BEGIN
        -- Remover constraints antigos
        ALTER TABLE channels DROP CONSTRAINT IF EXISTS channels_type_check;
        ALTER TABLE channels DROP CONSTRAINT IF EXISTS channels_type_check1;
        -- Adicionar constraint atualizado
        ALTER TABLE channels ADD CONSTRAINT channels_type_check
          CHECK (type IN ('whatsapp', 'whatsapp_cloud', 'facebook', 'instagram', 'telegram', 'email', 'website', 'twilio_sms'));
      EXCEPTION
        WHEN others THEN
          RAISE NOTICE 'Channels type constraint migration: %', SQLERRM;
      END $$;
    `);
    console.log('[DB] Channel type constraint updated (email, website, twilio_sms added)');
  } catch (error: any) {
    console.warn('[DB] Migration warning:', error.message);
  }

  // Migração: Adicionar 'deleted' ao status check da tabela channels (soft-delete)
  try {
    await pool.query(`
      DO $$
      BEGIN
        ALTER TABLE channels DROP CONSTRAINT IF EXISTS channels_status_check;
        ALTER TABLE channels ADD CONSTRAINT channels_status_check
          CHECK (status IN ('active', 'inactive', 'error', 'connecting', 'deleted'));
      EXCEPTION
        WHEN others THEN
          RAISE NOTICE 'Channels status constraint migration: %', SQLERRM;
      END $$;
    `);
    console.log('[DB] Channel status constraint updated (deleted added for soft-delete)');
  } catch (error: any) {
    console.warn('[DB] Channel status migration warning:', error.message);
  }

  // Migração: Adicionar colunas de IDs sociais à tabela leads
  try {
    await pool.query(`
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS telegram_id VARCHAR(100);
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS facebook_id VARCHAR(100);
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS instagram_id VARCHAR(100);
    `);
    // Criar índices para busca rápida
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_leads_telegram_id ON leads(telegram_id) WHERE telegram_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_leads_facebook_id ON leads(facebook_id) WHERE facebook_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_leads_instagram_id ON leads(instagram_id) WHERE instagram_id IS NOT NULL;
    `);
    console.log('[DB] Social IDs columns added to leads (telegram_id, facebook_id, instagram_id)');
  } catch (error: any) {
    console.warn('[DB] Social IDs migration warning:', error.message);
  }

  // Agendamentos (lead, assistente de IA, página Agendamentos): um só formato.
  // O código tinha três: title/description/scheduled_at, scheduled_date/scheduling_description e sem title.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS scheduled_conversations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        lead_id UUID REFERENCES leads(id) ON DELETE CASCADE,
        title VARCHAR(255),
        description TEXT,
        scheduled_at TIMESTAMP WITH TIME ZONE,
        status VARCHAR(50) DEFAULT 'pending',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      ALTER TABLE scheduled_conversations ADD COLUMN IF NOT EXISTS title VARCHAR(255);
      ALTER TABLE scheduled_conversations ADD COLUMN IF NOT EXISTS description TEXT;
      ALTER TABLE scheduled_conversations ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE scheduled_conversations ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'pending';
      ALTER TABLE scheduled_conversations ADD COLUMN IF NOT EXISTS conversation_id UUID;
      ALTER TABLE scheduled_conversations ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}';
      ALTER TABLE scheduled_conversations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW();
      UPDATE scheduled_conversations
         SET title = COALESCE(NULLIF(LEFT(description, 255), ''), 'Agendamento')
       WHERE title IS NULL OR title = '';
      CREATE INDEX IF NOT EXISTS idx_scheduled_conversations_user_status_at
        ON scheduled_conversations(user_id, status, scheduled_at);
      -- Tarefas antigas do browser entram uma só vez por conta; as contas que já as têm ficam marcadas
      ALTER TABLE users ADD COLUMN IF NOT EXISTS legacy_tasks_imported_at TIMESTAMP WITH TIME ZONE;
      UPDATE users SET legacy_tasks_imported_at = NOW()
       WHERE legacy_tasks_imported_at IS NULL
         AND id IN (SELECT user_id FROM scheduled_conversations WHERE metadata->>'source' = 'tasks_page');
    `);
  } catch (error: any) {
    console.warn('[DB] Scheduled conversations migration warning:', error.message);
  }

  // Índice para abrir o chat pelas mensagens mais recentes (e carregar as anteriores)
  try {
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
        ON messages(conversation_id, created_at DESC, id DESC);
    `);
  } catch (error: any) {
    console.warn('[DB] Messages index warning:', error.message);
  }

  // Migração: Adicionar colunas Stripe à tabela plans
  try {
    await pool.query(`
      ALTER TABLE plans ADD COLUMN IF NOT EXISTS stripe_product_id VARCHAR(100);
      ALTER TABLE plans ADD COLUMN IF NOT EXISTS stripe_price_monthly_id VARCHAR(100);
      ALTER TABLE plans ADD COLUMN IF NOT EXISTS stripe_price_annual_id VARCHAR(100);
    `);
    console.log('[DB] Stripe columns added to plans (stripe_product_id, stripe_price_monthly_id, stripe_price_annual_id)');

    const stripeDefaults: Record<string, {
      productId: string | null;
      priceMonthlyId: string | null;
      priceAnnualId: string | null;
    }> = {
      business: {
        productId: process.env.STRIPE_BUSINESS_PRODUCT_ID || null,
        priceMonthlyId: process.env.STRIPE_BUSINESS_PRICE_MONTHLY_ID || null,
        priceAnnualId: process.env.STRIPE_BUSINESS_PRICE_ANNUAL_ID || null,
      },
      enterprise: {
        productId: process.env.STRIPE_ENTERPRISE_PRODUCT_ID || null,
        priceMonthlyId: process.env.STRIPE_ENTERPRISE_PRICE_MONTHLY_ID || null,
        priceAnnualId: process.env.STRIPE_ENTERPRISE_PRICE_ANNUAL_ID || null,
      },
    };

    for (const [planId, stripeConfig] of Object.entries(stripeDefaults)) {
      if (!stripeConfig.priceMonthlyId && !stripeConfig.priceAnnualId) continue;

      // Sync Stripe IDs from env (source of truth for payment routing).
      // Do NOT overwrite price_monthly / price_annual — those are managed via the admin panel.
      await pool.query(
        `UPDATE plans
         SET stripe_product_id       = COALESCE($1, stripe_product_id),
             stripe_price_monthly_id = COALESCE($2, stripe_price_monthly_id),
             stripe_price_annual_id  = COALESCE($3, stripe_price_annual_id)
         WHERE id = $4;`,
        [
          stripeConfig.productId,
          stripeConfig.priceMonthlyId,
          stripeConfig.priceAnnualId,
          planId,
        ]
      );
      console.log(`[DB] Plan "${planId}" Stripe IDs synced from env (prices preserved from DB).`);
    }
  } catch (error: any) {
    console.warn('[DB] Stripe migration warning:', error.message);
  }

  // Migração: Criar tabela lead_interactions (rastreamento de interações)
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS lead_interactions (
          id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
          conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
          channel_id UUID REFERENCES channels(id) ON DELETE SET NULL,
          interaction_type VARCHAR(50) NOT NULL,
          direction VARCHAR(10),
          content VARCHAR(1000),
          details JSONB DEFAULT '{}'::jsonb,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_lead_interactions_lead_id ON lead_interactions(lead_id);
      CREATE INDEX IF NOT EXISTS idx_lead_interactions_user_id ON lead_interactions(user_id);
      CREATE INDEX IF NOT EXISTS idx_lead_interactions_created_at ON lead_interactions(created_at);
      CREATE INDEX IF NOT EXISTS idx_lead_interactions_type ON lead_interactions(interaction_type);
    `);
    console.log('[DB] ✅ lead_interactions table created/verified');
  } catch (error: any) {
    console.warn('[DB] lead_interactions migration warning:', error.message);
  }

  // Migração: Fila de mensagens + lock para assistente IA (debounce/mutex como no n8n)
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS assistant_message_queue (
          id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
          conversation_id      UUID    NOT NULL,
          user_id              UUID    NOT NULL,
          channel_id           UUID    NOT NULL,
          channel_type         VARCHAR(50) NOT NULL DEFAULT 'whatsapp',
          message_content      TEXT    NOT NULL,
          remote_jid           VARCHAR(255),
          contact_phone        VARCHAR(255),
          contact_name         VARCHAR(255),
          credentials          JSONB,
          media_type           VARCHAR(50),
          media_url            TEXT,
          incoming_message_id  VARCHAR(255),
          created_at           TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_amq_conversation_id ON assistant_message_queue(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_amq_created_at      ON assistant_message_queue(created_at);
      -- Add missing columns to existing deployments
      ALTER TABLE assistant_message_queue ADD COLUMN IF NOT EXISTS media_type          VARCHAR(50);
      ALTER TABLE assistant_message_queue ADD COLUMN IF NOT EXISTS media_url           TEXT;
      ALTER TABLE assistant_message_queue ADD COLUMN IF NOT EXISTS incoming_message_id VARCHAR(255);

      CREATE TABLE IF NOT EXISTS assistant_processing_lock (
          conversation_id UUID PRIMARY KEY,
          locked_at       TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          expires_at      TIMESTAMP WITH TIME ZONE DEFAULT (NOW() + INTERVAL '90 seconds')
      );
    `);
    console.log('[DB] ✅ assistant_message_queue + assistant_processing_lock created/verified');
  } catch (error: any) {
    console.warn('[DB] assistant queue migration warning:', error.message);
  }

  // ── whatsapp_lid em leads ──────────────────────────────────────────────────
  // Armazena o @lid (Linked Device ID) do WhatsApp para lookups futuros
  // quando o remoteJid é apenas LID e não um número de telefone real.
  try {
    await pool.query(`
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_lid TEXT;
      CREATE INDEX IF NOT EXISTS idx_leads_whatsapp_lid ON leads(whatsapp_lid) WHERE whatsapp_lid IS NOT NULL;
    `);
    console.log('[DB] ✅ whatsapp_lid column added to leads');
  } catch (error: any) {
    console.warn('[DB] whatsapp_lid migration warning:', error.message);
  }

  // ── first_status_change_at em leads ───────────────────────────────────────
  try {
    await pool.query(`
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS first_status_change_at TIMESTAMPTZ;
    `);
    console.log('[DB] ✅ first_status_change_at column added to leads');
  } catch (error: any) {
    console.warn('[DB] first_status_change_at migration warning:', error.message);
  }

  // ── Migration: file_attachments (storage retention & lifecycle) ─────────────
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS file_attachments (
        id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id        UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message_id     UUID         REFERENCES messages(id) ON DELETE SET NULL,
        campaign_id    UUID         REFERENCES campaigns(id) ON DELETE SET NULL,
        bucket         VARCHAR(255) NOT NULL DEFAULT 'leadflow-uploads',
        storage_key    TEXT         NOT NULL,
        public_url     TEXT         NOT NULL,
        file_name      VARCHAR(500),
        mime_type      VARCHAR(255),
        size_bytes     BIGINT,
        folder_type    VARCHAR(50)  NOT NULL,
        is_temporary   BOOLEAN      NOT NULL DEFAULT true,
        retention_days INTEGER,
        expires_at     TIMESTAMPTZ,
        deleted_at     TIMESTAMPTZ,
        status         VARCHAR(20)  NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active', 'expired', 'deleted')),
        created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_file_attachments_user_id    ON file_attachments(user_id);
      CREATE INDEX IF NOT EXISTS idx_file_attachments_message_id ON file_attachments(message_id);
      CREATE INDEX IF NOT EXISTS idx_file_attachments_expires_at ON file_attachments(expires_at) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_file_attachments_status     ON file_attachments(status);
      CREATE INDEX IF NOT EXISTS idx_file_attachments_public_url ON file_attachments(public_url);
      CREATE INDEX IF NOT EXISTS idx_file_attachments_created_at ON file_attachments(created_at DESC);
    `);
    console.log('[DB] ✅ file_attachments table created/verified');
  } catch (error: any) {
    console.warn('[DB] file_attachments migration warning:', error.message);
  }

  // ── Migration 018: Preservar conversas quando canal é deletado ────────────
  try {
    // Tornar channel_id nullable (era NOT NULL antes)
    await pool.query(`ALTER TABLE conversations ALTER COLUMN channel_id DROP NOT NULL`);
    console.log('[DB] ✅ conversations.channel_id agora é nullable');
  } catch (error: any) {
    // Ignora se já for nullable
    if (!error.message?.includes('does not exist') && !error.message?.includes('already')) {
      console.warn('[DB] Migration 018 (nullable channel_id) warning:', error.message);
    }
  }

  try {
    // Trocar FK de ON DELETE CASCADE para ON DELETE SET NULL
    await pool.query(`
      ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_channel_id_fkey;
      ALTER TABLE conversations
        ADD CONSTRAINT conversations_channel_id_fkey
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE SET NULL;
    `);
    console.log('[DB] ✅ conversations.channel_id FK alterado para ON DELETE SET NULL');
  } catch (error: any) {
    console.warn('[DB] Migration 018 (SET NULL FK) warning:', error.message);
  }

  try {
    // Coluna para guardar info do canal deletado
    await pool.query(`
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS deleted_channel_info JSONB DEFAULT NULL;
    `);
    console.log('[DB] ✅ conversations.deleted_channel_info adicionada');
  } catch (error: any) {
    console.warn('[DB] Migration 018 (deleted_channel_info) warning:', error.message);
  }

  // ── Migration 019: remarketing_flows ──────────────────────────────────────
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS remarketing_flows (
        id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id       UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name          VARCHAR(255) NOT NULL,
        description   TEXT         NOT NULL DEFAULT '',
        status        VARCHAR(20)  NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('active', 'paused', 'draft')),
        trigger_type  VARCHAR(50)  NOT NULL
                        CHECK (trigger_type IN ('funnel_stage', 'tag', 'inactivity', 'purchase', 'lead_score')),
        trigger_label VARCHAR(255) NOT NULL DEFAULT '',
        steps         JSONB        NOT NULL DEFAULT '[]',
        enrolled_leads INTEGER     NOT NULL DEFAULT 0,
        conversions   INTEGER      NOT NULL DEFAULT 0,
        template_id   VARCHAR(100),
        created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_remarketing_flows_user_id ON remarketing_flows(user_id);
      CREATE INDEX IF NOT EXISTS idx_remarketing_flows_status  ON remarketing_flows(status);
      CREATE OR REPLACE FUNCTION update_remarketing_flows_updated_at()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
      $$;
      DROP TRIGGER IF EXISTS trg_remarketing_flows_updated_at ON remarketing_flows;
      CREATE TRIGGER trg_remarketing_flows_updated_at
        BEFORE UPDATE ON remarketing_flows
        FOR EACH ROW EXECUTE FUNCTION update_remarketing_flows_updated_at();
    `);
    console.log('[DB] ✅ remarketing_flows table created/verified');
  } catch (error: any) {
    console.warn('[DB] remarketing_flows migration warning:', error.message);
  }

  // Motor dos fluxos: o estado de cada lead fica na base de dados (as esperas sobrevivem aos
  // deploys), com regras por fluxo e a data em que o lead entrou na etapa atual.
  try {
    await pool.query(`
      ALTER TABLE remarketing_flows ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}';
      ALTER TABLE remarketing_flows DROP CONSTRAINT IF EXISTS remarketing_flows_trigger_type_check;
      ALTER TABLE remarketing_flows ADD CONSTRAINT remarketing_flows_trigger_type_check
        CHECK (trigger_type IN ('funnel_stage', 'tag', 'inactivity', 'purchase', 'lead_score', 'conversation_idle'));

      CREATE TABLE IF NOT EXISTS flow_enrollments (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        flow_id     UUID NOT NULL,
        lead_id     UUID NOT NULL,
        user_id     UUID NOT NULL,
        enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      -- As inscrições antigas não têm passos por correr: ficam como concluídas
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS status       VARCHAR(20) NOT NULL DEFAULT 'completed';
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS step_index   INTEGER     NOT NULL DEFAULT 0;
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS next_run_at  TIMESTAMPTZ;
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS attempts     INTEGER     NOT NULL DEFAULT 0;
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS stop_reason  VARCHAR(50);
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS context      JSONB       NOT NULL DEFAULT '{}';
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS log          JSONB       NOT NULL DEFAULT '[]';
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS replied_at   TIMESTAMPTZ;
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS converted_at TIMESTAMPTZ;
      ALTER TABLE flow_enrollments ADD COLUMN IF NOT EXISTS finished_at  TIMESTAMPTZ;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_flow_enrollments_active
        ON flow_enrollments(flow_id, lead_id) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_flow_enrollments_due
        ON flow_enrollments(next_run_at) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_flow_enrollments_lead
        ON flow_enrollments(lead_id, enrolled_at DESC);
      CREATE INDEX IF NOT EXISTS idx_flow_enrollments_flow
        ON flow_enrollments(flow_id, enrolled_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_in_created
        ON messages(created_at) WHERE direction = 'in';

      -- Os leads que já existem ficam a NULL (o motor usa o updated_at): preenchê-los aqui
      -- passava o updated_at de todos para agora
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS stage_changed_at TIMESTAMPTZ;
      ALTER TABLE leads ALTER COLUMN stage_changed_at SET DEFAULT NOW();
      CREATE OR REPLACE FUNCTION touch_lead_stage_changed_at()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status IS DISTINCT FROM OLD.status THEN NEW.stage_changed_at = NOW(); END IF;
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS trg_leads_stage_changed_at ON leads;
      CREATE TRIGGER trg_leads_stage_changed_at
        BEFORE UPDATE ON leads
        FOR EACH ROW EXECUTE FUNCTION touch_lead_stage_changed_at();
    `);
    console.log('[DB] ✅ flow engine tables verified');
  } catch (error: any) {
    console.warn('[DB] flow engine migration warning:', error.message);
  }

  // Motor das campanhas de WhatsApp: cada destinatário fica na base de dados (sobrevive aos
  // deploys, retomar não repete ninguém) e o ritmo de envio fica na campanha.
  try {
    await pool.query(`
      ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}';
      ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS next_send_at TIMESTAMPTZ;
      ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS consecutive_errors INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS campaign_recipients (
        id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        campaign_id     UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        channel_id      UUID,
        lead_id         UUID,
        phone           VARCHAR(80) NOT NULL,
        name            TEXT,
        position        INTEGER NOT NULL DEFAULT 0,
        status          VARCHAR(20) NOT NULL DEFAULT 'pending',
        skip_reason     VARCHAR(40),
        error           TEXT,
        conversation_id UUID,
        external_id     TEXT,
        sent_at         TIMESTAMPTZ,
        replied_at      TIMESTAMPTZ,
        opted_out_at    TIMESTAMPTZ,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      -- Qual das variações da mensagem recebeu (0 = a mensagem principal)
      ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS variant SMALLINT;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_campaign_recipients_phone ON campaign_recipients(campaign_id, phone);
      CREATE INDEX IF NOT EXISTS idx_campaign_recipients_queue
        ON campaign_recipients(campaign_id, position) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_campaign_recipients_user_phone ON campaign_recipients(user_id, phone, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_campaign_recipients_lead ON campaign_recipients(lead_id, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_campaign_recipients_channel_sent
        ON campaign_recipients(channel_id, sent_at) WHERE status = 'sent';
      CREATE INDEX IF NOT EXISTS idx_campaign_recipients_awaiting
        ON campaign_recipients(sent_at) WHERE status = 'sent' AND replied_at IS NULL;

      -- Consumo do plano: um registo por mensagem de campanha enviada. Não depende da campanha
      -- (apagar ou cancelar a campanha não devolve mensagens ao plano)
      CREATE TABLE IF NOT EXISTS campaign_sends (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        campaign_id UUID,
        channel_id  UUID,
        sent_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_campaign_sends_user ON campaign_sends(user_id, sent_at);

      -- Conversões para a Meta: de que anúncio veio o lead (o último clique) e os eventos do
      -- funil enviados pela API de Conversões (um por lead e evento)
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS ad_referral JSONB;
      -- WhatsApp por código QR: escondido nas contas novas (revisão da Meta); a administração
      -- pode permiti-lo conta a conta
      ALTER TABLE users ADD COLUMN IF NOT EXISTS allow_whatsapp_qr BOOLEAN NOT NULL DEFAULT FALSE;
      -- Opções de canais extra que a administração liga por conta (ex.: 'whatsapp_cloud_token')
      ALTER TABLE users ADD COLUMN IF NOT EXISTS channel_options JSONB NOT NULL DEFAULT '[]'::jsonb;
      -- Conversas fixadas no topo da inbox (como no WhatsApp)
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;

      -- Segurança: logins (com e sem sucesso), verificação em dois passos e palavras-passe, com o
      -- IP e o país reais (vindos da Cloudflare). Falhas com um email que não existe ficam sem user_id.
      CREATE TABLE IF NOT EXISTS security_events (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id     UUID REFERENCES users(id) ON DELETE CASCADE,
        email       VARCHAR(255),
        type        VARCHAR(40) NOT NULL,
        ip          VARCHAR(64),
        country     VARCHAR(8),
        user_agent  TEXT,
        detail      TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_security_events_user ON security_events(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_security_events_email ON security_events(LOWER(email), created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_security_events_ip ON security_events(ip, created_at DESC);
      CREATE TABLE IF NOT EXISTS meta_events (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        lead_id     UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
        event_name  VARCHAR(40) NOT NULL,
        stage       VARCHAR(60),
        value       NUMERIC(12, 2),
        via_ad      BOOLEAN NOT NULL DEFAULT FALSE,
        status      VARCHAR(20) NOT NULL DEFAULT 'pending',
        attempts    INTEGER NOT NULL DEFAULT 0,
        error       TEXT,
        sent_at     TIMESTAMPTZ,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (lead_id, event_name)
      );
      CREATE INDEX IF NOT EXISTS idx_meta_events_user ON meta_events(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_meta_events_retry ON meta_events(updated_at) WHERE status = 'failed';
      -- Estados do WhatsApp oficial que chegam antes de a mensagem estar gravada (cloud-status.service)
      CREATE TABLE IF NOT EXISTS wa_status_buffer (
        external_id VARCHAR(255) NOT NULL,
        status      VARCHAR(20) NOT NULL,
        payload     JSONB NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (external_id, status)
      );
      -- Origem do envio (etapa do funil, assistente, automação, teste) e moeda do valor (ex.: MZN)
      ALTER TABLE meta_events ADD COLUMN IF NOT EXISTS source VARCHAR(20);
      ALTER TABLE meta_events ADD COLUMN IF NOT EXISTS currency VARCHAR(3);
      CREATE INDEX IF NOT EXISTS idx_meta_events_pending ON meta_events(user_id, created_at) WHERE status IN ('pending', 'failed');
    `);
    console.log('[DB] ✅ campaign engine tables verified');
  } catch (error: any) {
    console.warn('[DB] campaign engine migration warning:', error.message);
  }

  // Chamadas dos agentes de voz contam para os minutos do plano: apagar o agente não pode apagar
  // o histórico (apagar e criar de novo repunha os minutos). ON DELETE CASCADE → SET NULL.
  try {
    await pool.query(`
      DO $
      DECLARE c record;
      BEGIN
        IF to_regclass('public.voice_agent_calls') IS NULL THEN RETURN; END IF;
        ALTER TABLE voice_agent_calls ALTER COLUMN voice_agent_id DROP NOT NULL;
        FOR c IN SELECT conname FROM pg_constraint
                  WHERE conrelid = 'voice_agent_calls'::regclass AND confrelid = 'voice_agents'::regclass
                    AND contype = 'f' AND confdeltype = 'c'
        LOOP
          EXECUTE format('ALTER TABLE voice_agent_calls DROP CONSTRAINT %I', c.conname);
          ALTER TABLE voice_agent_calls ADD CONSTRAINT voice_agent_calls_voice_agent_id_fkey
            FOREIGN KEY (voice_agent_id) REFERENCES voice_agents(id) ON DELETE SET NULL;
        END LOOP;
      END $$;
      -- Chamadas agendadas dos agentes de voz (pedidas pelo cliente ou novas tentativas): voice-followup.service
      CREATE TABLE IF NOT EXISTS voice_callbacks (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        voice_agent_id  UUID REFERENCES voice_agents(id) ON DELETE SET NULL,
        channel_id      UUID,
        lead_id         UUID REFERENCES leads(id) ON DELETE SET NULL,
        conversation_id UUID,
        phone           VARCHAR(50) NOT NULL,
        scheduled_at    TIMESTAMPTZ NOT NULL,
        reason          TEXT,
        source          VARCHAR(20) NOT NULL DEFAULT 'requested',
        status          VARCHAR(30) NOT NULL DEFAULT 'pending',
        attempt         INTEGER NOT NULL DEFAULT 0,
        last_error      TEXT,
        call_row_id     UUID,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_voice_callbacks_due ON voice_callbacks(scheduled_at) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_voice_callbacks_user ON voice_callbacks(user_id, status);
      ALTER TABLE voice_callbacks ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
      CREATE INDEX IF NOT EXISTS idx_voice_callbacks_list ON voice_callbacks((metadata->>'list_id')) WHERE source = 'list';
      -- Instâncias da Evolution cujo webhook já usa o endereço com token (os pedidos sem token deixam de ser aceites)
      CREATE TABLE IF NOT EXISTS evolution_webhook_tokens (
        instance    VARCHAR(200) PRIMARY KEY,
        migrated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      -- Segurança: data da última troca de palavra-passe (tokens emitidos antes deixam de valer)
      ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
      -- Email provado (código de confirmação, recuperação ou login Google). As contas que já existiam
      -- ficam marcadas como provadas; as novas começam por false até haver prova.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_proven BOOLEAN;
      UPDATE users SET email_proven = true WHERE email_proven IS NULL;
      ALTER TABLE users ALTER COLUMN email_proven SET DEFAULT false;
      CREATE TABLE IF NOT EXISTS voice_ambience_sounds (
        name        VARCHAR(30) PRIMARY KEY,
        version     INTEGER NOT NULL,
        sample_rate INTEGER NOT NULL,
        pcm         BYTEA NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS voice_tools (
        name        VARCHAR(60) PRIMARY KEY,
        tool_id     VARCHAR(120) NOT NULL,
        fingerprint VARCHAR(32),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_voice_agent_calls_usage
        ON voice_agent_calls(user_id, created_at) WHERE metadata->>'source' = 'whatsapp_call';
    `);
  } catch (error: any) {
    console.warn('[DB] voice_agent_calls migration warning:', error.message);
  }

  // ── Migration 021: Team Inbox ─────────────────────────────────────────────
  try {
    // Colunas de atribuição em conversations
    await pool.query(`
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assignee_id  UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assigned_team VARCHAR(100) DEFAULT NULL;
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assigned_at  TIMESTAMPTZ DEFAULT NULL;
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assigned_by  UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS priority     VARCHAR(20)  NOT NULL DEFAULT 'normal';
    `);
    console.log('[DB] ✅ conversations team columns added');
  } catch (error: any) {
    console.warn('[DB] Migration 021 (conversations columns) warning:', error.message);
  }

  try {
    // Ampliar status constraint para incluir 'resolved'
    await pool.query(`
      DO $$
      BEGIN
        ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_status_check;
        ALTER TABLE conversations ADD CONSTRAINT conversations_status_check
          CHECK (status IN ('open','pending','resolved','closed','snoozed'));
      EXCEPTION WHEN others THEN
        RAISE NOTICE 'conversations_status_check: %', SQLERRM;
      END $$;
    `);
    console.log('[DB] ✅ conversations status constraint updated (resolved added)');
  } catch (error: any) {
    console.warn('[DB] Migration 021 (status constraint) warning:', error.message);
  }

  try {
    // Índices
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_conversations_assignee_id ON conversations(assignee_id);
      CREATE INDEX IF NOT EXISTS idx_conversations_priority    ON conversations(priority);
    `);
  } catch (error: any) {
    console.warn('[DB] Migration 021 (indexes) warning:', error.message);
  }

  try {
    // Tabela team_members
    await pool.query(`
      CREATE TABLE IF NOT EXISTS team_members (
        id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id     UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_id      UUID         REFERENCES users(id) ON DELETE SET NULL,
        email        VARCHAR(255) NOT NULL,
        name         VARCHAR(255) NOT NULL,
        role         VARCHAR(50)  NOT NULL DEFAULT 'agent',
        team         VARCHAR(100) DEFAULT NULL,
        is_active    BOOLEAN      NOT NULL DEFAULT TRUE,
        invited_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        accepted_at  TIMESTAMPTZ  DEFAULT NULL,
        avatar_url   TEXT         DEFAULT NULL,
        created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        UNIQUE(owner_id, email)
      );
      CREATE INDEX IF NOT EXISTS idx_team_members_owner_id ON team_members(owner_id);
      CREATE INDEX IF NOT EXISTS idx_team_members_user_id  ON team_members(user_id);
    `);
    console.log('[DB] ✅ team_members table created/verified');
  } catch (error: any) {
    console.warn('[DB] Migration 021 (team_members) warning:', error.message);
  }

  try {
    // Tabela conversation_assignments (histórico)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS conversation_assignments (
        id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID        NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        user_id         UUID        NOT NULL,
        assignee_id     UUID        REFERENCES users(id) ON DELETE SET NULL,
        assigned_team   VARCHAR(100) DEFAULT NULL,
        assigned_by     UUID        REFERENCES users(id) ON DELETE SET NULL,
        note            TEXT        DEFAULT NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_conv_assignments_conv     ON conversation_assignments(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_conv_assignments_assignee ON conversation_assignments(assignee_id);
    `);
    console.log('[DB] ✅ conversation_assignments table created/verified');
  } catch (error: any) {
    console.warn('[DB] Migration 021 (conversation_assignments) warning:', error.message);
  }

  try {
    // Tabela conversation_internal_notes
    await pool.query(`
      CREATE TABLE IF NOT EXISTS conversation_internal_notes (
        id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID        NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        author_id       UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        content         TEXT        NOT NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_internal_notes_conv ON conversation_internal_notes(conversation_id);
    `);
    console.log('[DB] ✅ conversation_internal_notes table created/verified');
  } catch (error: any) {
    console.warn('[DB] Migration 021 (internal_notes) warning:', error.message);
  }

  try {
    // Tabela conversation_activity_logs
    await pool.query(`
      CREATE TABLE IF NOT EXISTS conversation_activity_logs (
        id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID        NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        actor_id        UUID        REFERENCES users(id) ON DELETE SET NULL,
        action          VARCHAR(100) NOT NULL,
        metadata        JSONB       DEFAULT '{}',
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_activity_logs_conv  ON conversation_activity_logs(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_activity_logs_actor ON conversation_activity_logs(actor_id);
    `);
    console.log('[DB] ✅ conversation_activity_logs table created/verified');
  } catch (error: any) {
    console.warn('[DB] Migration 021 (activity_logs) warning:', error.message);
  }

  try {
    // Tabela routing_rules (estrutura para automação futura)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS routing_rules (
        id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name        VARCHAR(255) NOT NULL,
        is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
        priority    INTEGER      NOT NULL DEFAULT 0,
        conditions  JSONB        NOT NULL DEFAULT '[]',
        action_type VARCHAR(50)  NOT NULL DEFAULT 'assign_agent',
        action_data JSONB        NOT NULL DEFAULT '{}',
        created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_routing_rules_owner ON routing_rules(owner_id);
    `);
    console.log('[DB] ✅ routing_rules table created/verified');
  } catch (error: any) {
    console.warn('[DB] Migration 021 (routing_rules) warning:', error.message);
  }

  // ── Migration 022: Workspaces + Workspace Invites (multi-tenant) ─────────────

  try {
    // workspaces: one per owner account (1-to-1 for now, extensible to N later)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id        UUID         NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        name            VARCHAR(255) NOT NULL,
        avatar_url      TEXT         DEFAULT NULL,
        plan            VARCHAR(50)  NOT NULL DEFAULT 'free',
        plan_limits     JSONB        DEFAULT NULL,
        plan_expires_at TIMESTAMPTZ  DEFAULT NULL,
        settings        JSONB        NOT NULL DEFAULT '{}',
        created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_workspaces_owner_id ON workspaces(owner_id);
    `);
    console.log('[DB] ✅ workspaces table created/verified');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (workspaces) warning:', error.message);
  }

  try {
    // Backfill one workspace per existing user
    await pool.query(`
      INSERT INTO workspaces (owner_id, name, plan, plan_limits)
      SELECT id,
             COALESCE(NULLIF(TRIM(name), ''), email),
             COALESCE(plan, subscription_plan, 'free'),
             plan_limits
      FROM users
      ON CONFLICT (owner_id) DO NOTHING;
    `);
    console.log('[DB] ✅ workspaces backfilled from users');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (workspaces backfill) warning:', error.message);
  }

  try {
    // workspace_invites: token-based email invites
    await pool.query(`
      CREATE TABLE IF NOT EXISTS workspace_invites (
        id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id UUID         NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        email        VARCHAR(255) NOT NULL,
        role         VARCHAR(50)  NOT NULL DEFAULT 'agent',
        token        VARCHAR(255) NOT NULL UNIQUE,
        status       VARCHAR(50)  NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','accepted','expired','revoked')),
        invited_by   UUID         REFERENCES users(id) ON DELETE SET NULL,
        expires_at   TIMESTAMPTZ  NOT NULL DEFAULT (NOW() + INTERVAL '7 days'),
        accepted_at  TIMESTAMPTZ  DEFAULT NULL,
        accepted_by  UUID         REFERENCES users(id) ON DELETE SET NULL,
        created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        UNIQUE(workspace_id, email)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_invites_workspace ON workspace_invites(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_workspace_invites_token     ON workspace_invites(token);
      CREATE INDEX IF NOT EXISTS idx_workspace_invites_email     ON workspace_invites(email);
    `);
    console.log('[DB] ✅ workspace_invites table created/verified');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (workspace_invites) warning:', error.message);
  }

  try {
    // Add workspace_id to team_members and backfill
    await pool.query(`
      ALTER TABLE team_members
        ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE;
    `);
    await pool.query(`
      UPDATE team_members tm
      SET    workspace_id = w.id
      FROM   workspaces w
      WHERE  w.owner_id = tm.owner_id
        AND  tm.workspace_id IS NULL;
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_team_members_workspace_id ON team_members(workspace_id);
    `);
    console.log('[DB] ✅ team_members.workspace_id added/backfilled');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (team_members.workspace_id) warning:', error.message);
  }

  try {
    // Add workspace_id to conversations and backfill
    await pool.query(`
      ALTER TABLE conversations
        ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE;
    `);
    await pool.query(`
      UPDATE conversations c
      SET    workspace_id = w.id
      FROM   workspaces w
      WHERE  w.owner_id = c.user_id
        AND  c.workspace_id IS NULL;
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_conversations_workspace_id ON conversations(workspace_id);
    `);
    console.log('[DB] ✅ conversations.workspace_id added/backfilled');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (conversations.workspace_id) warning:', error.message);
  }

  try {
    // Add status column to team_members for invite lifecycle
    await pool.query(`
      ALTER TABLE team_members
        ADD COLUMN IF NOT EXISTS status VARCHAR(50) NOT NULL DEFAULT 'active'
        CHECK (status IN ('pending','active','inactive'));
    `);
    // Mark rows without user_id (never accepted) as pending
    await pool.query(`
      UPDATE team_members SET status = 'pending'
      WHERE user_id IS NULL AND status = 'active';
    `);
    console.log('[DB] ✅ team_members.status added/backfilled');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (team_members.status) warning:', error.message);
  }

  try {
    // Add invited_by to team_members
    await pool.query(`
      ALTER TABLE team_members
        ADD COLUMN IF NOT EXISTS invited_by UUID REFERENCES users(id) ON DELETE SET NULL;
    `);
    await pool.query(`
      ALTER TABLE team_members
        ADD COLUMN IF NOT EXISTS joined_at TIMESTAMPTZ DEFAULT NULL;
    `);
    // Backfill joined_at from accepted_at
    await pool.query(`
      UPDATE team_members SET joined_at = accepted_at WHERE accepted_at IS NOT NULL AND joined_at IS NULL;
    `);
    console.log('[DB] ✅ team_members.invited_by / joined_at added');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (team_members invited_by/joined_at) warning:', error.message);
  }

  // Auto-create workspace when new users register (trigger)
  try {
    await pool.query(`
      CREATE OR REPLACE FUNCTION create_workspace_for_user()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO workspaces (owner_id, name, plan, plan_limits)
        VALUES (
          NEW.id,
          COALESCE(NULLIF(TRIM(NEW.name), ''), NEW.email),
          COALESCE(NEW.plan, NEW.subscription_plan, 'free'),
          NEW.plan_limits
        )
        ON CONFLICT (owner_id) DO NOTHING;
        RETURN NEW;
      END;
      $$;

      DROP TRIGGER IF EXISTS trg_create_workspace_for_user ON users;
      CREATE TRIGGER trg_create_workspace_for_user
        AFTER INSERT ON users
        FOR EACH ROW EXECUTE FUNCTION create_workspace_for_user();
    `);
    console.log('[DB] ✅ workspace auto-create trigger installed');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (workspace trigger) warning:', error.message);
  }

  // Link pending team_members.user_id when matching user registers (trigger)
  try {
    await pool.query(`
      CREATE OR REPLACE FUNCTION link_pending_team_member()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE team_members
        SET user_id   = NEW.id,
            status    = 'active',
            joined_at = NOW()
        WHERE email = NEW.email
          AND user_id IS NULL;

        UPDATE workspace_invites
        SET status      = 'accepted',
            accepted_at = NOW(),
            accepted_by = NEW.id
        WHERE email = NEW.email
          AND status = 'pending';

        RETURN NEW;
      END;
      $$;

      DROP TRIGGER IF EXISTS trg_link_pending_team_member ON users;
      CREATE TRIGGER trg_link_pending_team_member
        AFTER INSERT ON users
        FOR EACH ROW EXECUTE FUNCTION link_pending_team_member();
    `);
    console.log('[DB] ✅ pending team member link trigger installed');
  } catch (error: any) {
    console.warn('[DB] Migration 022 (link pending member trigger) warning:', error.message);
  }

  // ── Migration 023: User Feedback ─────────────────────────────────────────
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_feedback (
        id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    UUID        REFERENCES users(id) ON DELETE SET NULL,
        type       VARCHAR(20) NOT NULL CHECK (type IN ('rating', 'problem')),
        stars      SMALLINT    CHECK (stars BETWEEN 1 AND 5),
        message    TEXT,
        user_email VARCHAR(255),
        user_name  VARCHAR(255),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_user_feedback_user_id    ON user_feedback(user_id);
      CREATE INDEX IF NOT EXISTS idx_user_feedback_created_at ON user_feedback(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_user_feedback_type       ON user_feedback(type);
    `);
    console.log('[DB] ✅ user_feedback table created/verified');
  } catch (error: any) {
    console.warn('[DB] Migration 023 (user_feedback) warning:', error.message);
  }

  // Migração 024: notificações Push Android (FCM)
  try {
    const primaryPath = path.join(__dirname, 'migrations', '024_push_notifications.sql');
    const fallbackPath = path.join(process.cwd(), 'src', 'database', 'migrations', '024_push_notifications.sql');
    const migrationPath = fs.existsSync(primaryPath) ? primaryPath : fallbackPath;
    await pool.query(fs.readFileSync(migrationPath, 'utf-8'));
    console.log('[DB] push_device_tokens, notification_preferences e campos Push prontos');
  } catch (error: any) {
    console.warn('[DB] Migration 024 (push notifications) warning:', error.message);
  }

  // Migração 025: direitos separados por fornecedor (Stripe, Google Play, carteiras e admin)
  try {
    const primaryPath = path.join(__dirname, 'migrations', '025_billing_subscriptions.sql');
    const fallbackPath = path.join(process.cwd(), 'src', 'database', 'migrations', '025_billing_subscriptions.sql');
    const migrationPath = fs.existsSync(primaryPath) ? primaryPath : fallbackPath;
    await pool.query(fs.readFileSync(migrationPath, 'utf-8'));
    console.log('[DB] billing_subscriptions pronta');
  } catch (error: any) {
    console.warn('[DB] Migration 025 (billing subscriptions) warning:', error.message);
  }

  // Migração 026: comentário → mensagem privada e pesquisas de leads (Google Maps)
  try {
    const primaryPath = path.join(__dirname, 'migrations', '026_comment_automations_lead_finder.sql');
    const fallbackPath = path.join(process.cwd(), 'src', 'database', 'migrations', '026_comment_automations_lead_finder.sql');
    const migrationPath = fs.existsSync(primaryPath) ? primaryPath : fallbackPath;
    await pool.query(fs.readFileSync(migrationPath, 'utf-8'));
    console.log('[DB] comment_automations, comment_replies e lead_searches prontas');
  } catch (error: any) {
    console.warn('[DB] Migration 026 (comentários e pesquisa de leads) warning:', error.message);
  }
};

export const initDatabase = async () => {
  // Ensure pool (and proxy bridge if needed) is ready before any query
  await initPool();
  try {
    const schema = readSchemaFile();
    await pool.query(schema);
    console.log('Database schema initialized successfully');
  } catch (error: any) {
    if (error.code === '42P07') {
      console.log('Tables already exist, skipping initialization');
    } else {
      console.error('Error initializing database:', error);
      throw error;
    }
  }

  // Sempre executar migrações pendentes
  await runPendingMigrations();
};
