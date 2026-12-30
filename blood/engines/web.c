/* What js/web.ts and js/acts.ts have done here because every request needs it. Included by quickjs.c.

   These only know the usual. For anything else they return undefined, and the script finds out what it is. */

static bool is_token(uint8_t c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c && strchr("!#$%&'*+-.^_`|~", c));
}

/* header(name, value): the name in small letters, if the value can stay as it is. */
NATIVE(header) {
    JSString *name = plain_text(argv[0]), *value = plain_text(argv[1]);
    if (!name || !value || !name->len) return JS_UNDEFINED;
    const uint8_t *n = str8(name), *v = str8(value);
    bool large = false;
    for (uint32_t i = 0; i < name->len; i++) {
        if (!is_token(n[i])) return JS_UNDEFINED;
        large |= n[i] >= 'A' && n[i] <= 'Z';
    }
    for (uint32_t i = 0; i < value->len; i++)
        if (!v[i] || v[i] == '\n' || v[i] == '\r') return JS_UNDEFINED;
    if (value->len && (v[0] <= ' ' || v[value->len - 1] <= ' ')) return JS_UNDEFINED;
    if (!large) return js_dup(argv[0]);
    char small[128];
    if (name->len > sizeof small) return JS_UNDEFINED;
    for (uint32_t i = 0; i < name->len; i++) small[i] = n[i] >= 'A' && n[i] <= 'Z' ? n[i] + 32 : n[i];
    return js_new_string8_len(ctx, small, name->len);
}

/* Whether a host stays as it is. One that ends in a number is an IPv4 address, which has other ways to write it. */
static bool usual_host(const uint8_t *at, const uint8_t *end) {
    const uint8_t *last = at;
    int parts = 1;
    for (const uint8_t *p = at; p < end; p++) {
        if (*p == '.') last = p + 1, parts++;
        else if (!((*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') || *p == '-' || *p == '_')) return false;
    }
    if (last == end) return false;
    if (*last < '0' || *last > '9') return true;
    if (parts != 4) return false;
    for (const uint8_t *p = at; p < end; p++) {
        const uint8_t *from = p;
        int n = 0;
        for (; p < end && *p != '.'; p++) {
            if (*p < '0' || *p > '9' || (n = n * 10 + *p - '0') > 255) return false;
        }
        if (p == from || (*from == '0' && p - from > 1)) return false;
    }
    return true;
}

/* url(text): [scheme, host, port, path, query] of a URL for http or https that's written the way it would be printed. */
NATIVE(url) {
    JSString *text = plain_text(argv[0]);
    if (!text) return JS_UNDEFINED;
    const uint8_t *s = str8(text), *end = s + text->len;
    int scheme = text->len > 7 && !memcmp(s, "http://", 7) ? 5 : text->len > 8 && !memcmp(s, "https://", 8) ? 6 : 0;
    if (!scheme) return JS_UNDEFINED;
    const uint8_t *host = s + scheme + 2, *p = host;
    while (p < end && *p != ':' && *p != '/') p++;
    const uint8_t *host_end = p, *port = p;
    if (p == end || p == host || !usual_host(host, p)) return JS_UNDEFINED;
    if (*p == ':') {
        int n = 0;
        port = ++p;
        for (; p < end && *p >= '0' && *p <= '9'; p++)
            if ((n = n * 10 + *p - '0') > 65535) return JS_UNDEFINED;
        if (p == port || *port == '0' || n == (scheme == 5 ? 80 : 443)) return JS_UNDEFINED;
    }
    const uint8_t *port_end = p, *path = p;
    if (p == end || *p != '/') return JS_UNDEFINED;
    for (; p < end && *p != '?'; p++) {
        // Of the rest that prints, these are written in another way in a path.
        if (*p <= ' ' || *p > '~' || strchr("\"#<>\\`{}", *p)) return JS_UNDEFINED;
        // `.` and `..`, which can be written as %2e too.
        if (*p == '/' && p + 1 < end && (p[1] == '.' || p[1] == '%')) return JS_UNDEFINED;
    }
    const uint8_t *query = p;
    for (; p < end; p++)
        if (*p <= ' ' || *p > '~' || strchr("\"#'<>", *p)) return JS_UNDEFINED;
    const uint8_t *from[5] = {s, host, port, path, query}, *to[5] = {s + scheme, host_end, port_end, query, end};
    JSValue parts[5];
    for (int i = 0; i < 5; i++) {
        parts[i] = js_new_string8_len(ctx, (const char *)from[i], to[i] - from[i]);
        if (JS_IsException(parts[i])) {
            while (i--) JS_FreeValue(ctx, parts[i]);
            return JS_EXCEPTION;
        }
    }
    JSValue all = js_create_array(ctx, 5, vc(parts));
    for (int i = 0; i < 5; i++) JS_FreeValue(ctx, parts[i]);
    return all;
}

/* promise(): one that fulfil() settles. */
NATIVE(promise) { return new_promise(ctx); }

/* fulfil(promise, value, failed): right away. The value mustn't be a promise. */
NATIVE(fulfil) {
    fulfill_or_reject_promise(ctx, argv[0], argv[1], JS_IsBool(argv[2]) && JS_VALUE_GET_BOOL(argv[2]));
    return JS_UNDEFINED;
}
