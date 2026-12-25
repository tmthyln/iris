<script setup lang="ts">
// The frame of the pages about Iris itself rather than about what is in the
// feeds. To add one: a child of the admin route, and its tab here.
const pages = [
    {name: 'admin-coverage', label: 'Feed coverage'},
]
</script>

<template>
  <div class="section">
    <h1 class="title mb-4">
      Admin
    </h1>
    <nav class="tabs" aria-label="Admin pages">
      <ul>
        <router-link
          v-for="page in pages"
          :key="page.name"
          v-slot="{href, navigate, isActive}"
          :to="{name: page.name}"
          custom
        >
          <li :class="{'is-active': isActive}">
            <a :href="href" :aria-current="isActive ? 'page' : undefined" @click="navigate">{{ page.label }}</a>
          </li>
        </router-link>
      </ul>
    </nav>
    <router-view />
  </div>
</template>
