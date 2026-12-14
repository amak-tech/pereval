-- The write and wakeup commit together. No notification for health reports.
CREATE FUNCTION dedicated_config_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('pereval_node_config', NEW.id);
    RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER dedicated_config_wakeup AFTER UPDATE OF config_version, disabled_categories, status, slug
ON dedicated_servers FOR EACH ROW EXECUTE FUNCTION dedicated_config_changed();
--> statement-breakpoint
CREATE FUNCTION dedicated_config_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    old_server text;
    new_server text;
BEGIN
    IF TG_TABLE_NAME = 'dedicated_custom_domains' THEN
        IF TG_OP <> 'INSERT' THEN
            SELECT server_id INTO old_server FROM dedicated_custom_services WHERE id = OLD.service_id;
        END IF;
        IF TG_OP <> 'DELETE' THEN
            SELECT server_id INTO new_server FROM dedicated_custom_services WHERE id = NEW.service_id;
        END IF;
    ELSE
        IF TG_OP <> 'INSERT' THEN old_server := OLD.server_id; END IF;
        IF TG_OP <> 'DELETE' THEN new_server := NEW.server_id; END IF;
    END IF;
    UPDATE dedicated_servers SET config_version = config_version + 1 WHERE id IN (old_server,new_server);
    RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER dedicated_services_dirty AFTER INSERT OR UPDATE OR DELETE ON dedicated_custom_services
FOR EACH ROW EXECUTE FUNCTION dedicated_config_dirty();
--> statement-breakpoint
CREATE TRIGGER dedicated_domains_dirty AFTER INSERT OR UPDATE OR DELETE ON dedicated_custom_domains
FOR EACH ROW EXECUTE FUNCTION dedicated_config_dirty();
--> statement-breakpoint
CREATE TRIGGER dedicated_ip_dirty AFTER INSERT OR UPDATE OR DELETE ON dedicated_ip_bindings
FOR EACH ROW EXECUTE FUNCTION dedicated_config_dirty();
--> statement-breakpoint
CREATE TRIGGER dedicated_exclusions_dirty AFTER INSERT OR UPDATE OR DELETE ON dedicated_exclusions
FOR EACH ROW EXECUTE FUNCTION dedicated_config_dirty();
