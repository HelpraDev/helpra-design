// Keep the patterns usable by the archive scanner without matching this file itself.
export const privateReleaseMaterial = /\bhelpra[ -](?:business|works|workshop)\b|\b(?:Business|Works|Workshop)\s*·|\bBusiness\s+owner\b|(?:design-catalog|common\/design\/projects)\/(?:business|works|workshop)\b|\bworks-chat-(?:[\w-]+)|\bhelpra-(?:mascot)|\.helpra-(?:chat)-|--(?:mascot|hw)-|маскот\s+helpra|терракотовая\s+бабочка|чат\s+helpra|виджет\s+поддержки|паттерны\s+и\s+виджет|\bwidget\.md\b|\bgit\.helpra\.ru\b/iu;
export const publicTextFile = /\.(?:css|html|[cm]?[jt]sx?|json|md|svg|txt|map|ya?ml)$/iu;
