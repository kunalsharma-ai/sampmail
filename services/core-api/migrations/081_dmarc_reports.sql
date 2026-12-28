-- Where receivers send DMARC reports for a domain, set per domain in Super Admin. Null: the DMARC record asks for none.
ALTER TABLE domains ADD COLUMN dmarc_report_to text;
