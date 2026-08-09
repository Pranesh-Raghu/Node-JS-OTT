// Shared by Home.jsx (add to watchlist) and Watchlist.jsx (remove from
// watchlist) so both toasts show a title's logo the same way, instead of
// each page reimplementing the same fallback logic separately.
export function ToastTitle({ title, logoUrl }) {
    if (!logoUrl) return <>"{title}"</>;
    return <img className="toast-title-logo" src={logoUrl} alt={title} />;
}
