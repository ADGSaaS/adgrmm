-- Support mailbox, second connection mode: Microsoft Graph with application permissions (client credentials), for Microsoft 365
-- shared mailboxes that have no sign-in. Additive only: existing rows keep working untouched.
ALTER TABLE support_mailbox DROP CONSTRAINT IF EXISTS support_mailbox_source_check;
ALTER TABLE support_mailbox ADD CONSTRAINT support_mailbox_source_check CHECK (source IN ('microsoft', 'imap', 'graph'));

-- The folder to read (a well-known name such as inbox, or a folder's display name) and the optional folder processed mail is moved to.
ALTER TABLE support_mailbox ADD COLUMN IF NOT EXISTS graph_folder text NOT NULL DEFAULT 'inbox';
ALTER TABLE support_mailbox ADD COLUMN IF NOT EXISTS graph_processed_folder text;
-- Where the last Graph delta query ended, so the next check only sees what changed and never reads old mail again.
ALTER TABLE support_mailbox ADD COLUMN IF NOT EXISTS graph_delta_link text;
-- Copy the people who were on the customer's email (CC) into the replies sent for the ticket.
ALTER TABLE support_mailbox ADD COLUMN IF NOT EXISTS reply_all boolean NOT NULL DEFAULT false;

-- Finding a ticket's thread: every message of a ticket, in order.
CREATE INDEX IF NOT EXISTS idx_email_messages_ticket ON email_messages (ticket_id, created_at);
