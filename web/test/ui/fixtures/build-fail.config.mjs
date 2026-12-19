// 负向自检专用：加载即抛错，用于验证 test:ui 在构建失败时退出非零。
// 只由 CHAINPERMIT_UI_SELFCHECK=build-fail 引用，正常回归不会用到。
throw new Error('负向自检：受控的构建失败')