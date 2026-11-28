import sanitizeHtml from 'sanitize-html';

export function sanitizeRichText(value: string | null | undefined): string {
    if (!value) return '';
    return sanitizeHtml(value, {
        allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'a', 'div'],
        allowedAttributes: {
            a: ['href', 'title', 'target', 'rel'],
            div: ['style'],
            p: ['style'],
            '*': ['class'],
        },
        allowedSchemes: ['http', 'https', 'mailto'],
        allowedSchemesByTag: { a: ['http', 'https', 'mailto'] },
        transformTags: {
            a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' }),
        },
    });
}
