<script setup lang="ts">
import { BadgeCheck, Boxes } from 'lucide-vue-next'
</script>
<template>
  <div class="document-art" aria-hidden="true">
    <div class="sheet back"></div>
    <div class="sheet middle"></div>
    <div class="sheet front"><Boxes /><i></i><i></i><i></i><BadgeCheck /></div>
  </div>
</template>
<style scoped>
.document-art { position: relative; width: 17em; height: 15em; pointer-events: none; }
.sheet { position: absolute; inset: 1.4em 3.6em; border-radius: 1em; border: 1px solid #ffffff99; box-shadow: 0 1em 2em #062e3526; }
.back { background: #2cb9a3; transform: rotate(-26deg) translate(-2em,-.5em); }
.middle { background: #a4ede0; transform: rotate(-9deg) translate(-1em,-.2em); }
.front { transform: rotate(10deg); padding: 1.4em; background: linear-gradient(130deg,#fff,#e3f6f2); }
.front svg:first-child { width: 2.5em; height: 2.5em; color: #138575; margin-bottom: .55em; }
.front i { display: block; width: 100%; height: .46em; background: #b5d5d3; border-radius: 1em; margin: .72em 0; }
.front i:nth-of-type(3) { width: 55%; }
.front svg:last-child { position: absolute; right: -1.5em; bottom: -1em; width: 5em; height: 5em; fill: #078372; color: white; stroke-width: 1.4; }
</style>
