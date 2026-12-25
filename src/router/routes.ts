import HomePage from "../components/HomePage.vue";

export default [
    {
        name: 'home',
        path: '/',
        component: HomePage,
    }, {
        name: 'subscription',
        path: '/subscriptions/:guid',
        component: () => import('../components/SubscriptionView.vue'),
        props: true,
    }, {
        name: 'item',
        path: '/subscriptions/item/:guid',
        component: () => import('../components/ItemView.vue'),
        props: true,
    }, {
        name: 'downloads',
        path: '/downloads',
        component: () => import('../components/DownloadsView.vue'),
    }, {
        // Pages about Iris itself; AdminView.vue lists them as tabs
        name: 'admin',
        path: '/admin',
        component: () => import('../components/admin/AdminView.vue'),
        redirect: {name: 'admin-coverage'},
        children: [
            {
                name: 'admin-coverage',
                path: 'coverage',
                component: () => import('../components/admin/CoverageView.vue'),
            },
        ],
    },
]
