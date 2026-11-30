-- The People list of a customer is its contact list (customer_contacts) plus the requesters its tickets already have.
-- Matching a ticket's requester to a person is by email, so look it up without scanning.
CREATE INDEX IF NOT EXISTS customer_contacts_client_email_idx ON customer_contacts (client_id, lower(email)) WHERE email IS NOT NULL;
