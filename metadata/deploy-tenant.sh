#!/usr/bin/env bash
set -eo pipefail

# Configuration — paths relative to the script location, matching build-metadata.sh
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="${BUILD_DIR:-$SCRIPT_DIR/build}"
HASURA_ENDPOINT="http://localhost:8080"
# Required at runtime — never hardcode a secret in this script.
HASURA_ADMIN_SECRET="${HASURA_ADMIN_SECRET:-}"

# ─────────────────────────────────────────────────────────────────────────────
# create_metadata_source
# All log output goes to stderr — only tenant_name goes to stdout
# ─────────────────────────────────────────────────────────────────────────────
create_metadata_source() {
    local tenant="$1"
    local temp_dir="$2"
    local hasura_endpoint="$3"
    local admin_secret="$4"

    echo "===========================================" >&2
    echo "Deploying metadata for tenant: $tenant" >&2
    echo "===========================================" >&2

    if [ ! -d "$BUILD_DIR/$tenant" ]; then
        echo "❌ Error: No metadata found for tenant '$tenant'. Run build-metadata.sh first." >&2
        return 1
    fi

    mkdir -p "$temp_dir/metadata/databases/default/tables"
    mkdir -p "$temp_dir/metadata/databases/default/functions"

    cat > "$temp_dir/config.yaml" << EOL
version: 3
endpoint: ${hasura_endpoint}
admin_secret: ${admin_secret}
metadata_directory: metadata
EOL

    if [ -d "$BUILD_DIR/$tenant/databases/tables" ]; then
        echo "Copying table definitions for $tenant..." >&2
        cp -r "$BUILD_DIR/$tenant/databases/tables"/* \
            "$temp_dir/metadata/databases/default/tables/"
    else
        echo "⚠️  Warning: No tables directory found at $BUILD_DIR/$tenant/databases/tables/" >&2
    fi

    if [ -d "$BUILD_DIR/$tenant/databases/functions" ]; then
        echo "Copying function definitions for $tenant..." >&2
        cp -r "$BUILD_DIR/$tenant/databases/functions"/* \
            "$temp_dir/metadata/databases/default/functions/"
    fi

    local tenant_name
    if [ -f "$BUILD_DIR/$tenant/databases/databases.yaml" ]; then
        tenant_name=$(grep -m 1 "name:" "$BUILD_DIR/$tenant/databases/databases.yaml" \
            | sed 's/.*name:\s*\([^ ]*\).*/\1/')
        echo "Found tenant name in databases.yaml: $tenant_name" >&2
    else
        tenant_name="$tenant"
        echo "No databases.yaml found, using tenant name: $tenant_name" >&2
    fi

    # Robust source existence check: list configured sources and test membership
    # with jq, instead of matching the string "error" in a response body.
    local tenant_env_var
    tenant_env_var="$(printf '%s' "$tenant_name" | tr '[:lower:]-' '[:upper:]_')_DATABASE_URL"
    echo "Checking if source ${tenant_name} already exists..." >&2
    local sources_resp
    sources_resp=$(curl -sS -X POST "${hasura_endpoint}/v1/metadata" \
        -H "X-Hasura-Admin-Secret: ${admin_secret}" \
        -H "Content-Type: application/json" \
        -d '{"type": "export_metadata", "args": {}}')

    if echo "$sources_resp" | jq -e --arg n "$tenant_name" \
        '((.metadata // .).sources // []) | any(.name == $n)' >/dev/null 2>&1; then
        echo "Source $tenant_name already exists, skipping creation" >&2
    else
        echo "Source $tenant_name doesn't exist, creating it..." >&2
        local source_file
        local source_code
        source_file=$(mktemp)
        source_code=$(curl -sS -o "$source_file" -w '%{http_code}' \
            -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d "{
                \"type\": \"pg_add_source\",
                \"args\": {
                    \"name\": \"${tenant_name}\",
                    \"configuration\": {
                        \"connection_info\": {
                            \"database_url\": {\"from_env\": \"${tenant_env_var}\"},
                            \"isolation_level\": \"read-committed\",
                            \"use_prepared_statements\": false
                        }
                    }
                }
            }")
        local source_body
        source_body=$(cat "$source_file")
        rm -f "$source_file"

        if [ "$source_code" != "200" ] || echo "$source_body" | jq -e 'type == "object" and has("error")' >/dev/null 2>&1; then
            echo "❌ Failed to create source for $tenant_name" >&2
            echo "Error: $source_body" >&2
            return 1
        fi
    fi

    echo "✅ Tenant source created/verified: $tenant_name" >&2
    echo "$tenant_name"
}

# ─────────────────────────────────────────────────────────────────────────────
# process_metadata_tables
# Bulk-tracks all tables in a single pg_track_tables call per tenant.
# -----------------------------------------------------------------------------
process_metadata_tables() {
    local tenant="$1"
    local tenant_name="$2"
    local temp_dir="$3"
    local hasura_endpoint="$4"
    local admin_secret="$5"

    echo "⚙️  Processing tables for $tenant_name..."

    local tables_dir="$temp_dir/metadata/databases/default/tables"
    if [ ! -d "$tables_dir" ]; then
        echo "⚠️  No tables directory found, skipping table tracking"
        return 0
    fi

    local table_files=()
    while IFS= read -r -d '' f; do
        case "$(basename "$f")" in
            tables.yaml | functions.yaml) continue ;;
            *) table_files+=("$f") ;;
        esac
    done < <(find "$tables_dir" -maxdepth 1 -type f -name '*.yaml' -print0)

    if [ "${#table_files[@]}" -eq 0 ]; then
        echo "⚠️  No table definitions found for $tenant_name"
        return 0
    fi

    # One yq pass over all table YAML, then a single jq pass to shape the args.
    local all_desired_tables
    all_desired_tables=$(yq -o json e '.' "${table_files[@]}" 2>/dev/null \
        | jq -s 'map(select(type == "object" and ((.table.name? // "") != ""))) | map({ table: { name: .table.name, schema: (.table.schema // "public") }, configuration: (.configuration // {}) })') || {
        echo "❌ Failed to read table metadata for $tenant_name" >&2
        return 1
    }

    # Fetch current metadata to find missing tables and reconcile existing configurations.
    local existing_metadata
    existing_metadata=$(curl -fsS -X POST "${hasura_endpoint}/v1/metadata" \
        -H "X-Hasura-Admin-Secret: ${admin_secret}" \
        -H "Content-Type: application/json" \
        -d '{"type":"export_metadata","args":{}}') || return 1
    # Untrack tables the YAML no longer lists, so a table dropped by a migration
    # does not leave Hasura with inconsistent metadata. cascade also removes
    # relationships and permissions that point at it.
    local tables_to_untrack
    tables_to_untrack=$(jq -cn --arg source "$tenant_name" \
        --argjson metadata "$existing_metadata" --argjson desired "$all_desired_tables" \
        '[$desired[].table] as $wanted
         | [$metadata | (.metadata // .).sources[]? | select(.name == $source) | .tables[]?.table
            | select(. as $t | $wanted | index($t) | not)]') || return 1

    if [ "$tables_to_untrack" != "[]" ]; then
        echo "🔎 Untracking tables no longer in metadata for $tenant_name: $(echo "$tables_to_untrack" | jq -r 'map(.schema + "." + .name) | join(", ")')"

        # Once Hasura restarts after a migration drops a table, the table is
        # still exported but marked inconsistent, and pg_untrack_table refuses it
        # ("already-untracked"). Those entries are removed from the metadata
        # instead; tables Hasura still holds go through pg_untrack_table.
        local inconsistent_metadata
        inconsistent_metadata=$(curl -fsS -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d '{"type":"get_inconsistent_metadata","args":{}}') || return 1
        local stale_tables
        stale_tables=$(jq -cn --arg source "$tenant_name" \
            --argjson inconsistent "$inconsistent_metadata" --argjson untrack "$tables_to_untrack" \
            '[$inconsistent.inconsistent_objects[]? | select(.type == "table" and (.definition | type) == "object")
              | select((.name // "") | endswith(" in source " + $source)) | .definition | {schema, name}] as $gone
             | $untrack | map(select(. as $t | $gone | index($t)))') || return 1
        local live_untrack_actions
        live_untrack_actions=$(jq -cn --arg source "$tenant_name" \
            --argjson untrack "$tables_to_untrack" --argjson stale "$stale_tables" \
            '$untrack | map(select(. as $t | $stale | index($t) | not)
             | {type: "pg_untrack_table", args: {source: $source, table: ., cascade: true}})') || return 1

        if [ "$live_untrack_actions" != "[]" ]; then
            local untrack_response
            untrack_response=$(curl -sS --fail-with-body -X POST "${hasura_endpoint}/v1/metadata" \
                -H "X-Hasura-Admin-Secret: ${admin_secret}" \
                -H "Content-Type: application/json" \
                -d "$(jq -cn --argjson actions "$live_untrack_actions" '{type:"bulk", args:$actions}')") || {
                echo "❌ Error untracking tables for $tenant_name: $untrack_response" >&2
                return 1
            }
        fi

        if [ "$stale_tables" != "[]" ]; then
            echo "🔎 Removing tables whose database table no longer exists for $tenant_name: $(echo "$stale_tables" | jq -r 'map(.schema + "." + .name) | join(", ")')"
            # Export again (after the untracks above) with the resource version,
            # so a concurrent metadata change makes the replace fail instead of
            # being overwritten.
            local current_metadata
            current_metadata=$(curl -fsS -X POST "${hasura_endpoint}/v1/metadata" \
                -H "X-Hasura-Admin-Secret: ${admin_secret}" \
                -H "Content-Type: application/json" \
                -d '{"type":"export_metadata","version":2,"args":{}}') || return 1
            local replace_payload
            replace_payload=$(jq -c --arg source "$tenant_name" --argjson stale "$stale_tables" \
                '. as $current | {type: "replace_metadata", version: 2, resource_version: $current.resource_version,
                  args: {allow_inconsistent_metadata: true,
                         metadata: ($current.metadata | .sources |= map(
                           if .name == $source then .tables |= map(select(.table as $t | $stale | index($t) | not)) else . end))}}' \
                <<<"$current_metadata") || return 1
            local replace_response
            replace_response=$(curl -sS --fail-with-body -X POST "${hasura_endpoint}/v1/metadata" \
                -H "X-Hasura-Admin-Secret: ${admin_secret}" \
                -H "Content-Type: application/json" \
                --data-binary @- <<<"$replace_payload") || {
                echo "❌ Error removing dropped tables for $tenant_name: $replace_response" >&2
                return 1
            }
        fi
    fi

    local tables_json
    tables_json=$(jq -cn --arg source "$tenant_name" \
        --argjson metadata "$existing_metadata" --argjson desired "$all_desired_tables" \
        '[$metadata | (.metadata // .).sources[] | select(.name == $source) | .tables[]?.table] as $tracked | $desired | map(select(.table as $object | $tracked | index($object) | not))') || return 1

    if [ -n "$tables_json" ] && [ "$tables_json" != "[]" ] && [ "$tables_json" != "null" ]; then
        local track_payload
        track_payload=$(jq -cn --arg source "$tenant_name" --argjson tables "$tables_json" \
            '{type:"pg_track_tables", args:{source:$source, tables:($tables | map(. + {source:$source}))}}')

        echo "🔎 Bulk-tracking tables for $tenant_name..."
        local track_response
        track_response=$(curl -sS -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d "$track_payload")

        if echo "$track_response" | jq -e 'type == "object" and has("error")' >/dev/null 2>&1; then
            echo "❌ Error tracking tables for $tenant_name: $track_response"
            return 1
        fi
        echo "✅ Successfully tracked tables for $tenant_name"
    else
        echo "ℹ️  All tables already tracked for $tenant_name"
    fi

    # Reconcile configuration for already-tracked tables whose configuration differs from YAML
    local table_customizations
    table_customizations=$(jq -cn --arg source "$tenant_name" \
        --argjson metadata "$existing_metadata" --argjson desired "$all_desired_tables" \
        'def norm: if . == null then {} else . as $cfg | ((($cfg.column_config // {}) | to_entries | map(select(.value.custom_name? != null) | {key: .key, value: .value.custom_name}) | from_entries) as $derived | ($cfg + {custom_column_names: ((($cfg.custom_column_names // {}) + $derived)), column_config: {}}) | with_entries(select(((.key == "custom_root_fields" or .key == "column_config" or .key == "custom_column_names") and ((.value == null) or (.value == {}) or (.value == []))) | not))) end;
         [$metadata | (.metadata // .).sources[]? | select(.name == $source) | .tables[]?] as $tracked |
         $desired | map(. as $d | ($tracked | map(select(.table == $d.table)) | .[0]) as $current |
         select($current != null and (($current.configuration | norm) != ($d.configuration | norm))) |
         {type: "pg_set_table_customization", args: {source: $source, table: .table, configuration: .configuration}})') || return 1

    if [ -n "$table_customizations" ] && [ "$table_customizations" != "[]" ] && [ "$table_customizations" != "null" ]; then
        echo "🔎 Reconciling table configurations for $tenant_name..."
        local table_customizations_payload
        table_customizations_payload=$(jq -cn --argjson actions "$table_customizations" '{type:"bulk", args:$actions}')
        local table_customizations_response
        table_customizations_response=$(curl -sS --fail-with-body -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d "$table_customizations_payload") || {
            echo "❌ Error reconciling table configurations for $tenant_name: $table_customizations_response" >&2
            return 1
        }

        if echo "$table_customizations_response" | jq -e 'type == "object" and has("error")' >/dev/null 2>&1; then
            echo "❌ Error reconciling table configurations for $tenant_name: $table_customizations_response" >&2
            return 1
        fi
        echo "✅ Successfully reconciled table configurations for $tenant_name"
    fi

    local raw_tables_json
    raw_tables_json=$(yq -o json e '.' "${table_files[@]}" 2>/dev/null \
        | jq -s 'map(if type == "array" then .[] else . end) | map(select(type == "object" and ((.table.name? // "") != "")))') || true

    # Create relationships before permissions: select filters such as
    # `conversation: {guest_id: ...}` are rejected until the relationship exists.
    local desired_rels
    desired_rels=$(echo "$raw_tables_json" | jq --arg source "$tenant_name" \
        '[.[] | . as $tbl | { name: $tbl.table.name, schema: ($tbl.table.schema // "public") } as $t
          | ((.object_relationships // [])[] | {kind: "object", args: { source: $source, table: $t, name: .name, using: .using }}),
            ((.array_relationships // [])[] | {kind: "array", args: { source: $source, table: $t, name: .name, using: .using }})]' 2>/dev/null || echo "[]")

    if [ -n "$desired_rels" ] && [ "$desired_rels" != "[]" ] && [ "$desired_rels" != "null" ]; then
        local rel_meta
        rel_meta=$(curl -fsS -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d '{"type":"export_metadata","args":{}}') || return 1

        local rels_to_create
        rels_to_create=$(jq -cn --arg source "$tenant_name" \
            --argjson metadata "$rel_meta" --argjson desired "$desired_rels" \
            '[$metadata | (.metadata // .).sources[]? | select(.name == $source) | .tables[]? | .table as $t | ((.object_relationships // []) + (.array_relationships // []))[]? | {table: $t, name: .name}] as $tracked | $desired | map(select(. as $d | $tracked | any(.table == $d.args.table and .name == $d.args.name) | not))') || return 1

        if [ -n "$rels_to_create" ] && [ "$rels_to_create" != "[]" ]; then
            echo "🔎 Creating table relationships for $tenant_name..."
            local rels_payload rels_response
            rels_payload=$(jq -cn --argjson rels "$rels_to_create" \
                '{type:"bulk", args:($rels | map({type:("pg_create_" + .kind + "_relationship"), args:.args}))}')
            rels_response=$(curl -sS -X POST "${hasura_endpoint}/v1/metadata" \
                -H "X-Hasura-Admin-Secret: ${admin_secret}" \
                -H "Content-Type: application/json" \
                -d "$rels_payload") || return 1
            if echo "$rels_response" | jq -e 'type == "object" and has("error")' >/dev/null 2>&1; then
                echo "❌ Error creating table relationships for $tenant_name: $rels_response" >&2
                return 1
            fi
            echo "✅ Table relationships created for $tenant_name"
        fi
    fi

    # Reconcile select, insert and update permissions: create what the YAML adds,
    # replace what it changes and drop what it removes. `admin` is Hasura's
    # built-in full-access role, so YAML may list it but it is skipped here.
    local current_meta
    local managed_table_write_kinds
    managed_table_write_kinds=$(echo "$raw_tables_json" | jq -c '
        [.[] as $tbl
         | ["select", "insert", "update"][] as $kind
         | select($tbl[($kind + "_permissions")] != null)
         | { table: { name: $tbl.table.name, schema: ($tbl.table.schema // "public") }, kind: $kind }]
    ') || return 1

    if [ -n "$managed_table_write_kinds" ] && [ "$managed_table_write_kinds" != "[]" ] && [ "$managed_table_write_kinds" != "null" ]; then
        local desired_table_write_perms current_table_write_perms
        desired_table_write_perms=$(echo "$raw_tables_json" | jq -c --arg source "$tenant_name" '
            [.[] as $tbl
             | ["select", "insert", "update"][] as $kind
             | ($tbl[($kind + "_permissions")] // [])[]?
             | select(.role != "admin")
             | { source: $source,
                 table: { name: $tbl.table.name, schema: ($tbl.table.schema // "public") },
                 kind: $kind,
                 role: .role,
                 permission: .permission }]
        ') || return 1

        current_meta=$(curl -fsS -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d '{"type":"export_metadata","args":{}}') || return 1
        current_table_write_perms=$(jq -cn --arg source "$tenant_name" --argjson metadata "$current_meta" '
            [($metadata.metadata // $metadata).sources[]?
             | select(.name == $source)
             | .tables[]? as $entry
             | $entry.table as $table
             | ["select", "insert", "update"][] as $kind
             | $entry[($kind + "_permissions")][]? as $permission
             | { table: $table, kind: $kind, role: $permission.role, permission: $permission.permission }]
        ') || return 1

        local table_write_perms_to_drop table_write_perms_to_create
        table_write_perms_to_drop=$(jq -cn \
            --arg source "$tenant_name" \
            --argjson current "$current_table_write_perms" \
            --argjson desired "$desired_table_write_perms" \
            --argjson managed "$managed_table_write_kinds" '
            # Hasura exports neither comments nor a missing check the way YAML has them.
            def norm: del(.comment) | with_entries(select(.value != null));
            [$current[] as $permission
             | select($permission.role != "admin")
             | select(any($managed[]; .table == $permission.table and .kind == $permission.kind))
             | select(any($desired[];
                 .table == $permission.table and
                 .kind == $permission.kind and
                 .role == $permission.role and
                 (.permission | norm) == ($permission.permission | norm)
               ) | not)
             | { source: $source, table: $permission.table, kind: $permission.kind, role: $permission.role }]
        ') || return 1
        table_write_perms_to_create=$(jq -cn \
            --argjson current "$current_table_write_perms" \
            --argjson desired "$desired_table_write_perms" '
            def norm: del(.comment) | with_entries(select(.value != null));
            [$desired[] as $permission
             | select(any($current[];
                 .table == $permission.table and
                 .kind == $permission.kind and
                 .role == $permission.role and
                 (.permission | norm) == ($permission.permission | norm)
               ) | not)
             | $permission]
        ') || return 1

        local table_write_perms_payload table_write_perms_response
        table_write_perms_payload=$(jq -cn \
            --argjson drops "$table_write_perms_to_drop" \
            --argjson creates "$table_write_perms_to_create" '
            { type: "bulk",
              args:
                ([$drops[] | {
                    type: ("pg_drop_" + .kind + "_permission"),
                    args: { source: .source, table: .table, role: .role }
                 }] +
                 [$creates[] | {
                    type: ("pg_create_" + .kind + "_permission"),
                    args: { source: .source, table: .table, role: .role, permission: .permission }
                 }])
            }
        ') || return 1

        if [ "$table_write_perms_payload" != '{"type":"bulk","args":[]}' ]; then
            echo "🔎 Reconciling table permissions for $tenant_name..."
            if ! table_write_perms_response=$(curl -sS --fail-with-body -X POST "${hasura_endpoint}/v1/metadata" \
                -H "X-Hasura-Admin-Secret: ${admin_secret}" \
                -H "Content-Type: application/json" \
                -d "$table_write_perms_payload"); then
                echo "❌ Failed to reconcile table permissions for $tenant_name: $table_write_perms_response" >&2
                return 1
            fi
            if ! echo "$table_write_perms_response" | jq -e 'type == "object" or type == "array"' >/dev/null 2>&1; then
                echo "❌ Invalid response reconciling table permissions for $tenant_name: $table_write_perms_response" >&2
                return 1
            fi
            if echo "$table_write_perms_response" | jq -e 'type == "object" and has("error")' >/dev/null 2>&1; then
                echo "❌ Error reconciling table permissions for $tenant_name: $table_write_perms_response" >&2
                return 1
            fi
            echo "✅ Table permissions reconciled for $tenant_name"
        fi
    fi

    return 0
}

# ─────────────────────────────────────────────────────────────────────────────
# process_metadata_functions
# Tracks functions using the supported pg_track_function command in a bulk call.
# -----------------------------------------------------------------------------
process_metadata_functions() {
    local tenant="$1"
    local tenant_name="$2"
    local temp_dir="$3"
    local hasura_endpoint="$4"
    local admin_secret="$5"

    local functions_dir="$temp_dir/metadata/databases/default/functions"
    if [ ! -d "$functions_dir" ]; then
        return 0
    fi

    echo "⚙️  Processing functions for $tenant_name..."

    local function_files=()
    while IFS= read -r -d '' f; do
        case "$(basename "$f")" in
            tables.yaml | functions.yaml) continue ;;
            *) function_files+=("$f") ;;
        esac
    done < <(find "$functions_dir" -maxdepth 1 -type f -name '*.yaml' -print0)

    if [ "${#function_files[@]}" -eq 0 ]; then
        echo "⚠️  No function definitions found for $tenant_name"
        return 0
    fi

    local raw_functions_json
    raw_functions_json=$(yq -o json e '.' "${function_files[@]}" 2>/dev/null \
        | jq -s 'map(if type == "array" then .[] else . end) | map(select(type == "object")) | map({ function: (.function // {name: .name, schema: (.schema // "public")}), configuration: ((.configuration // {}) + { exposed_as: (.configuration.exposed_as // "query") }), permissions: (.permissions // []) }) | map(select((.function.name? // "") != ""))') || {
        echo "❌ Failed to read function metadata for $tenant_name" >&2
        return 1
    }

    local all_desired_functions
    all_desired_functions=$(echo "$raw_functions_json" | jq 'map({ function: .function, configuration: .configuration })')

    # Fetch current metadata to find missing functions and reconcile existing configurations.
    local existing_metadata
    existing_metadata=$(curl -fsS -X POST "${hasura_endpoint}/v1/metadata" \
        -H "X-Hasura-Admin-Secret: ${admin_secret}" \
        -H "Content-Type: application/json" \
        -d '{"type":"export_metadata","args":{}}') || return 1
    local functions_json
    functions_json=$(jq -cn --arg source "$tenant_name" \
        --argjson metadata "$existing_metadata" --argjson desired "$all_desired_functions" \
        '[$metadata | (.metadata // .).sources[] | select(.name == $source) | .functions[]?.function] as $tracked | $desired | map(select(.function as $object | $tracked | index($object) | not))') || return 1

    if [ -n "$functions_json" ] && [ "$functions_json" != "[]" ] && [ "$functions_json" != "null" ]; then
        local track_payload
        track_payload=$(jq -cn --arg source "$tenant_name" --argjson functions "$functions_json" \
            '{type:"bulk", args:($functions | map({type:"pg_track_function", args:(. + {source:$source})}))}')

        echo "🔎 Bulk-tracking functions for $tenant_name..."
        local track_response
        track_response=$(curl -sS -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d "$track_payload")

        if echo "$track_response" | jq -e 'type == "object" and has("error")' >/dev/null 2>&1; then
            echo "❌ Error tracking functions for $tenant_name: $track_response"
            return 1
        fi
        echo "✅ Successfully tracked functions for $tenant_name"
    else
        echo "ℹ️  All functions already tracked for $tenant_name"
    fi

    # Reconcile configuration for already-tracked functions whose configuration differs from YAML
    local function_customizations
    function_customizations=$(jq -cn --arg source "$tenant_name" \
        --argjson metadata "$existing_metadata" --argjson desired "$all_desired_functions" \
        'def norm: if . == null then {} else with_entries(select(((.key == "custom_root_fields" or .key == "column_config" or .key == "custom_column_names") and ((.value == null) or (.value == {}) or (.value == []))) | not)) end;
         [$metadata | (.metadata // .).sources[]? | select(.name == $source) | .functions[]?] as $tracked |
         $desired | map(. as $d | ($tracked | map(select(.function == $d.function)) | .[0]) as $current |
         select($current != null and (($current.configuration | norm) != ($d.configuration | norm))) |
         {type: "pg_set_function_customization", args: {source: $source, function: .function, configuration: .configuration}})') || return 1

    if [ -n "$function_customizations" ] && [ "$function_customizations" != "[]" ] && [ "$function_customizations" != "null" ]; then
        echo "🔎 Reconciling function configurations for $tenant_name..."
        local fn_customizations_payload
        fn_customizations_payload=$(jq -cn --argjson actions "$function_customizations" '{type:"bulk", args:$actions}')
        local fn_customizations_response
        fn_customizations_response=$(curl -sS --fail-with-body -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d "$fn_customizations_payload") || {
            echo "❌ Error reconciling function configurations for $tenant_name: $fn_customizations_response" >&2
            return 1
        }

        if echo "$fn_customizations_response" | jq -e 'type == "object" and has("error")' >/dev/null 2>&1; then
            echo "❌ Error reconciling function configurations for $tenant_name: $fn_customizations_response" >&2
            return 1
        fi
        echo "✅ Successfully reconciled function configurations for $tenant_name"
    fi

    # Re-fetch metadata so the permissions idempotency diff uses the post-tracking state.
    # (existing_metadata was fetched before pg_track_function calls, so it may be stale.)
    existing_metadata=$(curl -fsS -X POST "${hasura_endpoint}/v1/metadata" \
        -H "X-Hasura-Admin-Secret: ${admin_secret}" \
        -H "Content-Type: application/json" \
        -d '{"type":"export_metadata","args":{}}') || return 1

    # Drop function permissions the YAML no longer grants, so that removing a
    # role from a function file also removes it from a deployed Hasura.
    local perms_to_drop
    perms_to_drop=$(jq -cn --arg source "$tenant_name" \
        --argjson metadata "$existing_metadata" --argjson functions "$raw_functions_json" \
        '[$metadata | (.metadata // .).sources[]? | select(.name == $source) | .functions[]?
          | .function as $f
          | ($functions | map(select(.function == $f)) | first) as $declared
          | select($declared != null)
          | (.permissions // [])[]?.role as $role
          | select(($declared.permissions // []) | any(.role == $role) | not)
          | {type: "pg_drop_function_permission", args: {source: $source, function: $f, role: $role}}]') || return 1

    if [ "$perms_to_drop" != "[]" ]; then
        echo "🔎 Dropping function permissions no longer declared for $tenant_name..."
        local drop_payload drop_response
        drop_payload=$(jq -cn --argjson actions "$perms_to_drop" '{type:"bulk", args:$actions}')
        drop_response=$(curl -sS --fail-with-body -X POST "${hasura_endpoint}/v1/metadata" \
            -H "X-Hasura-Admin-Secret: ${admin_secret}" \
            -H "Content-Type: application/json" \
            -d "$drop_payload") || {
            echo "❌ Error dropping function permissions for $tenant_name: $drop_response" >&2
            return 1
        }
        echo "✅ Dropped function permissions no longer declared for $tenant_name"
    fi

    # Track function permissions
    local desired_perms
    desired_perms=$(echo "$raw_functions_json" | jq --arg source "$tenant_name" \
        '[.[] | select(.permissions != null and (.permissions | length) > 0) | . as $fn | .permissions[] | { source: $source, function: $fn.function, role: .role }]')

    if [ -n "$desired_perms" ] && [ "$desired_perms" != "[]" ] && [ "$desired_perms" != "null" ]; then
        local perms_to_create
        perms_to_create=$(jq -cn --arg source "$tenant_name" \
            --argjson metadata "$existing_metadata" --argjson desired "$desired_perms" \
            '[$metadata | (.metadata // .).sources[] | select(.name == $source) | .functions[]? | .function as $f | (.permissions // [])[]? | {function: $f, role: .role}] as $tracked | $desired | map(select(. as $d | $tracked | any(.function == $d.function and .role == $d.role) | not))')

        if [ -n "$perms_to_create" ] && [ "$perms_to_create" != "[]" ] && [ "$perms_to_create" != "null" ]; then
            echo "🔎 Creating function permissions for $tenant_name..."
            local perm_payload
            perm_payload=$(jq -cn --argjson perms "$perms_to_create" \
                '{type:"bulk", args:($perms | map({type:"pg_create_function_permission", args:.}))}')
            local perm_response
            perm_response=$(curl -sS -X POST "${hasura_endpoint}/v1/metadata" \
                -H "X-Hasura-Admin-Secret: ${admin_secret}" \
                -H "Content-Type: application/json" \
                -d "$perm_payload") || return 1
            if echo "$perm_response" | jq -e 'type == "object" and has("error")' >/dev/null 2>&1; then
                echo "❌ Error creating function permissions for $tenant_name: $perm_response" >&2
                return 1
            fi
            echo "✅ Function permissions updated for $tenant_name"
        fi
    fi
    return 0
}

# ─────────────────────────────────────────────────────────────────────────────
# deploy_tenant
# -----------------------------------------------------------------------------
deploy_tenant() {
    local tenant="$1"
    local hasura_endpoint="$2"
    local admin_secret="$3"
    local tenant_start=$SECONDS

    # Local temp dir only — no global TEMP_DIR, so parallel tenant deploys never
    # clobber each other's working directory.
    local temp_dir
    temp_dir=$(mktemp -d)

    local tenant_name
    if ! tenant_name=$(create_metadata_source "$tenant" "$temp_dir" "$hasura_endpoint" "$admin_secret"); then
        rm -rf "$temp_dir"
        return 1
    fi

    if ! process_metadata_tables "$tenant" "$tenant_name" "$temp_dir" "$hasura_endpoint" "$admin_secret"; then
        rm -rf "$temp_dir"
        return 1
    fi

    if ! process_metadata_functions "$tenant" "$tenant_name" "$temp_dir" "$hasura_endpoint" "$admin_secret"; then
        rm -rf "$temp_dir"
        return 1
    fi

    local tenant_elapsed=$(( SECONDS - tenant_start ))
    echo "⏱️  Deploy time for $tenant_name: ${tenant_elapsed}s"

    rm -rf "$temp_dir"
    return 0
}

# ─────────────────────────────────────────────────────────────────────────────
# main
# ─────────────────────────────────────────────────────────────────────────────
main() {
    local tenants=()
    local main_start=$SECONDS

    while [[ $# -gt 0 ]]; do
        case "$1" in
            --admin-secret) HASURA_ADMIN_SECRET="$2"; shift 2 ;;
            --endpoint)     HASURA_ENDPOINT="$2";     shift 2 ;;
            -*) echo "Unknown option: $1"; exit 1 ;;
            *)  tenants+=("$1"); shift ;;
        esac
    done

    if [ ${#tenants[@]} -eq 0 ]; then
        echo "Usage: ./deploy-tenant.sh tenant1 tenant2 ... [--admin-secret SECRET] [--endpoint URL]"
        exit 1
    fi

    if [ -z "$HASURA_ADMIN_SECRET" ]; then
        echo "❌ Error: HASURA_ADMIN_SECRET is required. Export it in the environment or pass --admin-secret." >&2
        exit 1
    fi

    echo "Deploying metadata for tenants: ${tenants[*]}"

    local successful_tenants=()
    local failed_tenants=()

    for tenant in "${tenants[@]}"; do
        if deploy_tenant "$tenant" "$HASURA_ENDPOINT" "$HASURA_ADMIN_SECRET"; then
            successful_tenants+=("$tenant")
        else
            failed_tenants+=("$tenant")
        fi
    done

    local total_elapsed=$(( SECONDS - main_start ))

    echo ""
    echo "====== DEPLOYMENT SUMMARY ======"
    echo "Total tenants processed:  ${#tenants[@]}"
    echo "Successful deployments:   ${#successful_tenants[@]}"
    echo "Failed deployments:       ${#failed_tenants[@]}"
    echo "Total deploy time:        ${total_elapsed}s"

    if [ ${#successful_tenants[@]} -gt 0 ]; then
        echo "Successfully deployed tenants: ${successful_tenants[*]}"
    fi

    if [ ${#failed_tenants[@]} -gt 0 ]; then
        echo "❌ Failed to deploy tenants: ${failed_tenants[*]}"
        exit 1
    fi

    echo "🎉 All tenants deployed successfully!"
}

main "$@"
