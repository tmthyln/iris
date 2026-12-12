import {createRouter, createWebHistory} from "vue-router";
import routes from './routes';
import {POPUP_PARAM, REAUTH_PARAM} from '../session.ts';

const router = createRouter({
    history: createWebHistory(import.meta.env.BASE_URL),
    routes,
});

// Drop the query params src/session.ts appends when signing in again with
// Cloudflare Access, so they don't linger in the address bar or bookmarks.
router.beforeEach((to) => {
    if (!(REAUTH_PARAM in to.query)) return
    const query = {...to.query}
    delete query[REAUTH_PARAM]
    delete query[POPUP_PARAM]
    return {path: to.path, query, hash: to.hash, replace: true}
})

export default router
