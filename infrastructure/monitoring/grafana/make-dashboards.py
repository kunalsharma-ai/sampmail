"""Writes the Grafana dashboards in grafana/dashboards/ (python3 grafana/make-dashboards.py). Edit here, not the JSON."""
import json, os

DS = {"type": "prometheus", "uid": "${datasource}"}
COLORS = {"sapphire": "#315CF5", "cyan": "#00CFE8", "violet": "#875CFF", "mint": "#00CFA6", "coral": "#FF7185", "gold": "#E7C58B"}

def panel(pid, title, kind, x, y, w, h, targets, unit="short", desc="", thresholds=None, color=None):
    p = {"id": pid, "title": title, "type": kind, "description": desc, "datasource": DS,
         "gridPos": {"x": x, "y": y, "w": w, "h": h},
         "targets": [{"refId": chr(65 + i), "datasource": DS, "expr": e, "legendFormat": l} for i, (e, l) in enumerate(targets)],
         "fieldConfig": {"defaults": {"unit": unit, "color": {"mode": "fixed", "fixedColor": color} if color else {"mode": "palette-classic"}}, "overrides": []},
         "options": {}}
    if thresholds:
        p["fieldConfig"]["defaults"]["thresholds"] = {"mode": "absolute", "steps": [{"color": c, "value": v} for v, c in thresholds]}
        p["fieldConfig"]["defaults"]["color"] = {"mode": "thresholds"}
    if kind == "timeseries":
        p["fieldConfig"]["defaults"]["custom"] = {"lineWidth": 2, "fillOpacity": 18, "gradientMode": "opacity", "showPoints": "never"}
        p["options"] = {"legend": {"displayMode": "list", "placement": "bottom"}, "tooltip": {"mode": "multi"}}
    if kind == "stat":
        p["options"] = {"reduceOptions": {"calcs": ["lastNotNull"]}, "colorMode": "background", "graphMode": "area", "textMode": "value"}
    return p

def dashboard(uid, title, desc, panels, extra_vars=()):
    return {"uid": uid, "title": title, "description": desc, "tags": ["sampmail"], "timezone": "browser", "schemaVersion": 39,
            "time": {"from": "now-6h", "to": "now"}, "refresh": "30s", "editable": True, "graphTooltip": 1,
            "templating": {"list": [{"name": "datasource", "type": "datasource", "query": "prometheus", "label": "Prometheus"}, *extra_vars]},
            "panels": panels, "annotations": {"list": []}}

OK, WARN, BAD = "#00CFA6", "#E7C58B", "#FF7185"
api = dashboard("sampmail-api", "SampMail — API and mail flow", "Requests, the mail queue, relays, pools, workers and the database, from every API process's /metrics.", [
    panel(1, "Emails waiting now", "stat", 0, 0, 4, 4, [("max(sampmail_mail_queue_due)", "")], desc="Queued or deferred and due to be sent.", thresholds=[(None, OK), (500, WARN), (5000, BAD)]),
    panel(2, "Longest wait", "stat", 4, 0, 4, 4, [("max(sampmail_mail_queue_lag_seconds)", "")], unit="s", desc="Alert at 5 minutes.", thresholds=[(None, OK), (60, WARN), (300, BAD)]),
    panel(3, "Sent this hour", "stat", 8, 0, 4, 4, [('max(sampmail_messages_last_hour{status="accepted"})', "")], color=COLORS["sapphire"]),
    panel(4, "Bounce rate this hour", "stat", 12, 0, 4, 4, [('max(sampmail_messages_last_hour{status="bounced"}) / clamp_min(max(sampmail_messages_last_hour{status=~"accepted|bounced"}), 1)', "")], unit="percentunit", thresholds=[(None, OK), (0.02, WARN), (0.05, BAD)]),
    panel(5, "Relays down", "stat", 16, 0, 4, 4, [("max(sampmail_relays_down)", "")], thresholds=[(None, OK), (1, BAD)]),
    panel(6, "Blocklisted addresses", "stat", 20, 0, 4, 4, [('max(sampmail_pool_ips{status="listed"})', "")], thresholds=[(None, OK), (1, BAD)]),
    panel(7, "Requests per second", "timeseries", 0, 4, 12, 8, [("sum by (status) (rate(sampmail_http_requests_total[5m]))", "{{status}}")], unit="reqps"),
    panel(8, "Answer time (95% of requests)", "timeseries", 12, 4, 12, 8, [('histogram_quantile(0.95, sum by (le, route) (rate(sampmail_http_request_duration_seconds_bucket{route!~"/metrics|/dav"}[5m])))', "{{route}}")], unit="s"),
    panel(9, "Emails this hour by outcome", "timeseries", 0, 12, 12, 8, [("max by (status) (sampmail_messages_last_hour)", "{{status}}")]),
    panel(10, "Errors by route (5xx per second)", "timeseries", 12, 12, 12, 8, [('sum by (route) (rate(sampmail_http_requests_total{status=~"5.."}[5m])) > 0', "{{route}}")], unit="reqps", color=COLORS["coral"]),
    panel(11, "Worker heartbeats (seconds since last round)", "timeseries", 0, 20, 12, 8, [("time() - max by (worker) (sampmail_worker_last_run_timestamp_seconds)", "{{worker}}")], unit="s", desc="Delivery alerts at 5 minutes, others at 15."),
    panel(12, "Webhooks waiting and failed", "timeseries", 12, 20, 12, 8, [("max(sampmail_webhooks_pending)", "waiting"), ("max(sampmail_webhooks_failed_last_hour)", "gave up (last hour)")]),
    panel(13, "Database connections", "timeseries", 0, 28, 12, 8, [("sum by (state) (sampmail_db_pool_connections)", "{{state}}")], desc="Any waiting connections mean DB_POOL_MAX is too small."),
    panel(14, "Event loop lag (p99)", "timeseries", 12, 28, 12, 8, [("max by (instance) (sampmail_nodejs_eventloop_lag_p99_seconds)", "{{instance}}")], unit="s"),
    panel(15, "Delivery guard actions (last hour)", "timeseries", 0, 36, 12, 8, [("max by (kind) (sampmail_delivery_guard_actions_last_hour)", "{{kind}}")], desc="Automatic holds, pauses and throttles."),
    panel(16, "Campaigns sending and automation runs", "timeseries", 12, 36, 12, 8, [("max(sampmail_campaigns_sending)", "campaigns sending"), ("max(sampmail_automation_runs_active)", "automation runs")]),
    panel(17, "Mail servers by state", "timeseries", 0, 44, 12, 8, [("max by (status) (sampmail_mail_servers)", "{{status}}")]),
    panel(18, "API memory", "timeseries", 12, 44, 12, 8, [("sampmail_process_resident_memory_bytes", "{{instance}}")], unit="bytes"),
])

inst = {"name": "instance", "type": "query", "datasource": DS, "query": 'label_values(up{job=~"mail-node"}, instance)', "includeAll": True, "multi": True, "current": {"text": "All", "value": "$__all"}, "label": "Server"}
servers = dashboard("sampmail-mail-servers", "SampMail — mail servers", "Machines made by the server wizard: Postfix, queues, disk, memory and backups.", [
    panel(1, "Postfix running", "stat", 0, 0, 6, 4, [("min(postfix_up)", "")], thresholds=[(None, BAD), (1, OK)]),
    panel(2, "Deferred emails", "stat", 6, 0, 6, 4, [('sum(postfix_showq_message_age_seconds_count{queue="deferred"})', "")], thresholds=[(None, OK), (100, WARN), (500, BAD)]),
    panel(3, "Hours since last backup", "stat", 12, 0, 6, 4, [('(time() - min(sampmail_backup_last_success_timestamp_seconds{instance=~"$instance"})) / 3600', "")], unit="h", thresholds=[(None, OK), (26, WARN), (36, BAD)]),
    panel(4, "Free disk (lowest)", "stat", 18, 0, 6, 4, [('min(node_filesystem_avail_bytes{mountpoint="/",instance=~"$instance"} / node_filesystem_size_bytes)', "")], unit="percentunit", thresholds=[(None, BAD), (0.1, WARN), (0.25, OK)]),
    panel(5, "Postfix queues", "timeseries", 0, 4, 12, 8, [("sum by (instance, queue) (postfix_showq_message_age_seconds_count)", "{{instance}} {{queue}}")]),
    panel(6, "Load", "timeseries", 12, 4, 12, 8, [('node_load5{instance=~"$instance"}', "{{instance}}")]),
    panel(7, "Free memory", "timeseries", 0, 12, 12, 8, [('node_memory_MemAvailable_bytes{instance=~"$instance"} / node_memory_MemTotal_bytes', "{{instance}}")], unit="percentunit"),
    panel(8, "Free disk", "timeseries", 12, 12, 12, 8, [('node_filesystem_avail_bytes{mountpoint="/",instance=~"$instance"} / node_filesystem_size_bytes', "{{instance}}")], unit="percentunit"),
    panel(9, "Network", "timeseries", 0, 20, 12, 8, [('sum by (instance) (rate(node_network_receive_bytes_total{device!="lo",instance=~"$instance"}[5m]))', "{{instance}} in"), ('sum by (instance) (rate(node_network_transmit_bytes_total{device!="lo",instance=~"$instance"}[5m]))', "{{instance}} out")], unit="Bps"),
    panel(10, "Backup size", "timeseries", 12, 20, 12, 8, [('sampmail_backup_last_size_bytes{instance=~"$instance"}', "{{instance}}")], unit="bytes"),
], extra_vars=[inst])

here = os.path.dirname(os.path.abspath(__file__))
for d in (api, servers):
    with open(os.path.join(here, "dashboards", d["uid"] + ".json"), "w") as f:
        json.dump(d, f, indent=2, ensure_ascii=False); f.write("\n")
print("wrote", api["uid"], servers["uid"])
