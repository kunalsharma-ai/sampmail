-- Hosting providers for the mail server wizard: each one's regions and the inputs its servers need (region, extra IPs,
-- reverse DNS name, MX name, IPv6 and any provider-specific details), defined by SampMail's platform team.
CREATE TABLE hosting_providers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  name        text NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  sort        int NOT NULL DEFAULT 100,
  regions     jsonb NOT NULL DEFAULT '[]',
  fields      jsonb NOT NULL DEFAULT '[]',
  port25      text NOT NULL DEFAULT 'unknown' CHECK (port25 IN ('open', 'on_request', 'blocked', 'unknown')),
  ptr_help    text NOT NULL DEFAULT '',
  notes       text NOT NULL DEFAULT '',
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE mail_servers
  ADD COLUMN provider_id     uuid REFERENCES hosting_providers(id) ON DELETE SET NULL,
  ADD COLUMN provider_inputs jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN extra_ipv4      inet[] NOT NULL DEFAULT '{}',
  ADD COLUMN ptr_host        citext,
  ADD COLUMN mx_host         citext;

-- Starting catalogue; the platform team edits it in Super Admin → Hosting providers. Check the providers' own pages
-- for current regions and port 25 rules.
INSERT INTO hosting_providers (slug, name, sort, regions, fields, port25, ptr_help, notes) VALUES
('hetzner', 'Hetzner', 10,
 '[{"code":"fsn1","label":"Falkenstein"},{"code":"nbg1","label":"Nuremberg"},{"code":"hel1","label":"Helsinki"},{"code":"ash","label":"Ashburn"},{"code":"hil","label":"Hillsboro"},{"code":"sin","label":"Singapore"}]',
 '[{"key":"region","label":"Region","type":"select","required":true},{"key":"additional_ipv4","label":"Additional IPv4 addresses","type":"ipv4_list","required":false,"help":"Primary IPs or floating IPs assigned to this server, for IP pools."},{"key":"ipv6","label":"IPv6 address","type":"ipv6","required":false},{"key":"ptr","label":"Reverse DNS (PTR) name","type":"hostname","required":true,"help":"Usually the host name."},{"key":"mx","label":"MX host name","type":"hostname","required":false,"help":"Leave empty to use the host name."},{"key":"server_id","label":"Hetzner server ID","type":"text","required":false,"placeholder":"12345678"}]',
 'on_request', 'Cloud Console → your server → Networking → click the IP → Edit reverse DNS.', 'Cloud servers: outgoing port 25 is blocked on new accounts; ask Hetzner support to unblock it once the first invoice is paid. Dedicated servers allow it.'),
('digitalocean', 'DigitalOcean', 20,
 '[{"code":"blr1","label":"Bangalore"},{"code":"sgp1","label":"Singapore"},{"code":"fra1","label":"Frankfurt"},{"code":"ams3","label":"Amsterdam"},{"code":"lon1","label":"London"},{"code":"nyc3","label":"New York"},{"code":"sfo3","label":"San Francisco"},{"code":"tor1","label":"Toronto"},{"code":"syd1","label":"Sydney"}]',
 '[{"key":"region","label":"Region","type":"select","required":true},{"key":"additional_ipv4","label":"Reserved IPs","type":"ipv4_list","required":false},{"key":"ipv6","label":"IPv6 address","type":"ipv6","required":false},{"key":"ptr","label":"Reverse DNS (PTR) name","type":"hostname","required":true,"help":"DigitalOcean sets it from the droplet name, so name the droplet exactly like this."},{"key":"mx","label":"MX host name","type":"hostname","required":false}]',
 'blocked', 'Rename the droplet to the host name; its reverse DNS follows the droplet name.', 'SMTP ports are blocked on droplets by default; DigitalOcean support decides on unblocking case by case.'),
('vultr', 'Vultr', 30,
 '[{"code":"bom","label":"Mumbai"},{"code":"del","label":"Delhi NCR"},{"code":"blr","label":"Bangalore"},{"code":"sgp","label":"Singapore"},{"code":"fra","label":"Frankfurt"},{"code":"ams","label":"Amsterdam"},{"code":"lhr","label":"London"},{"code":"ewr","label":"New Jersey"},{"code":"lax","label":"Los Angeles"}]',
 '[{"key":"region","label":"Region","type":"select","required":true},{"key":"additional_ipv4","label":"Additional IPv4 addresses","type":"ipv4_list","required":false},{"key":"ipv6","label":"IPv6 address","type":"ipv6","required":false},{"key":"ptr","label":"Reverse DNS (PTR) name","type":"hostname","required":true},{"key":"mx","label":"MX host name","type":"hostname","required":false}]',
 'on_request', 'Server → Settings → IPv4 → Reverse DNS.', 'Outgoing port 25 is blocked on new accounts; open a support ticket to unblock it.'),
('aws', 'Amazon Web Services (EC2)', 40,
 '[{"code":"ap-south-1","label":"Mumbai"},{"code":"ap-south-2","label":"Hyderabad"},{"code":"ap-southeast-1","label":"Singapore"},{"code":"eu-central-1","label":"Frankfurt"},{"code":"eu-west-1","label":"Ireland"},{"code":"us-east-1","label":"N. Virginia"},{"code":"us-west-2","label":"Oregon"}]',
 '[{"key":"region","label":"Region","type":"select","required":true},{"key":"elastic_ip","label":"Elastic IP allocation ID","type":"text","required":true,"placeholder":"eipalloc-0abc…","help":"Mail needs a fixed address: attach an Elastic IP and use it as the public IPv4."},{"key":"additional_ipv4","label":"Additional Elastic IPs","type":"ipv4_list","required":false},{"key":"ipv6","label":"IPv6 address","type":"ipv6","required":false},{"key":"ptr","label":"Reverse DNS (PTR) name","type":"hostname","required":true},{"key":"mx","label":"MX host name","type":"hostname","required":false}]',
 'on_request', 'EC2 console → Elastic IPs → select the address → Actions → Update reverse DNS.', 'Port 25 is throttled until AWS approves the "remove email sending limitations" request.'),
('ovhcloud', 'OVHcloud', 50,
 '[{"code":"gra","label":"Gravelines"},{"code":"sbg","label":"Strasbourg"},{"code":"rbx","label":"Roubaix"},{"code":"de1","label":"Frankfurt"},{"code":"uk1","label":"London"},{"code":"bhs","label":"Beauharnois"},{"code":"sgp","label":"Singapore"},{"code":"mum","label":"Mumbai"}]',
 '[{"key":"region","label":"Region","type":"select","required":true},{"key":"additional_ipv4","label":"Additional IPs","type":"ipv4_list","required":false},{"key":"ipv6","label":"IPv6 address","type":"ipv6","required":false},{"key":"ptr","label":"Reverse DNS (PTR) name","type":"hostname","required":true},{"key":"mx","label":"MX host name","type":"hostname","required":false}]',
 'open', 'Control panel → Bare Metal Cloud → Network → IP → ⋯ → Modify the reverse path.', ''),
('e2e-networks', 'E2E Networks', 60,
 '[{"code":"delhi","label":"Delhi NCR"},{"code":"mumbai","label":"Mumbai"},{"code":"chennai","label":"Chennai"}]',
 '[{"key":"region","label":"Region","type":"select","required":true},{"key":"additional_ipv4","label":"Additional IPv4 addresses","type":"ipv4_list","required":false},{"key":"ipv6","label":"IPv6 address","type":"ipv6","required":false},{"key":"ptr","label":"Reverse DNS (PTR) name","type":"hostname","required":true},{"key":"mx","label":"MX host name","type":"hostname","required":false}]',
 'unknown', 'Ask E2E Networks support to set reverse DNS for the address.', 'Check with E2E Networks that outgoing port 25 is allowed for your account.'),
('own-hardware', 'Own hardware or data centre', 90,
 '[]',
 '[{"key":"region","label":"Location","type":"text","required":false,"placeholder":"Pune office"},{"key":"additional_ipv4","label":"Additional IPv4 addresses","type":"ipv4_list","required":false},{"key":"ipv6","label":"IPv6 address","type":"ipv6","required":false},{"key":"ptr","label":"Reverse DNS (PTR) name","type":"hostname","required":true,"help":"Your internet provider sets this for your fixed IP."},{"key":"mx","label":"MX host name","type":"hostname","required":false}]',
 'unknown', 'Ask your internet provider to set reverse DNS for your fixed IP address.', 'Business internet lines often block port 25; check with your provider.');
