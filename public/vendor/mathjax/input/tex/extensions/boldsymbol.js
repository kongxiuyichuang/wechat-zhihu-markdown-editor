(function () {
  'use strict';
  if (typeof MathJax === 'undefined' || !MathJax._ || !MathJax._.input || !MathJax._.input.tex) return;
  var Configuration = MathJax._.input.tex.Configuration.Configuration;
  var CommandMap = MathJax._.input.tex.SymbolMap.CommandMap;
  var NodeUtil = MathJax._.input.tex.NodeUtil.default;
  var NodeFactory = MathJax._.input.tex.NodeFactory.NodeFactory;
  var BOLDVARIANT = {
    normal: 'bold',
    italic: 'bold-italic',
    fraktur: 'bold-fraktur',
    script: 'bold-script',
    'sans-serif': 'bold-sans-serif',
    'sans-serif-italic': 'sans-serif-bold-italic',
    '-tex-calligraphic': '-tex-bold-calligraphic',
    '-tex-oldstyle': '-tex-bold-oldstyle',
    '-tex-mathit': 'bold-italic'
  };
  new CommandMap('boldsymbol', { boldsymbol: ['Boldsymbol'] }, {
    Boldsymbol: function (parser, name) {
      var prev = parser.stack.env.boldsymbol;
      parser.stack.env.boldsymbol = true;
      var mml = parser.ParseArg(name);
      parser.stack.env.boldsymbol = prev;
      parser.Push(mml);
    }
  });
  Configuration.create('boldsymbol', {
    handler: { macro: ['boldsymbol'] },
    nodes: {
      token: function (factory, kind, def, text) {
        var token = NodeFactory.createToken(factory, kind, def, text);
        if (kind !== 'mspace' && factory.configuration.parser.stack.env.boldsymbol) {
          NodeUtil.setProperty(token, 'boldsymbol', true);
          factory.configuration.addNode('boldsymbol', token);
        }
        return token;
      }
    },
    postprocessors: [[function (arg) {
      var list = arg.data.getList('boldsymbol');
      for (var i = 0; i < list.length; i++) {
        var node = list[i];
        if (NodeUtil.getProperty(node, 'boldsymbol')) {
          NodeUtil.removeProperties(node, 'boldsymbol');
          var variant = NodeUtil.getAttribute(node, 'mathvariant');
          if (variant === null) {
            NodeUtil.setAttribute(node, 'mathvariant', 'bold');
          } else {
            NodeUtil.setAttribute(node, 'mathvariant', BOLDVARIANT[variant] || variant);
          }
        }
      }
    }, -6]]
  });
  if (MathJax.loader && typeof MathJax.loader.preLoad === 'function') {
    MathJax.loader.preLoad('[tex]/boldsymbol');
  }
})();
