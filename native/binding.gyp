{
  "targets": [
    {
      "target_name": "opencode_ipynb_native",
      "sources": ["src/opencode_ipynb_native.c"],
      "defines": ["NAPI_VERSION=8"],
      "conditions": [
        ["OS=='mac'", { "xcode_settings": { "OTHER_CFLAGS": ["-std=c11", "-D_DARWIN_C_SOURCE"] } }],
        ["OS!='win'", { "cflags": ["-std=c11", "-Wall"] }]
      ]
    }
  ]
}
