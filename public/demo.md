# 一篇可以直发的公众号推文

> 这是一份语法演示文档。左侧编辑，右侧实时预览；改完点右上角「复制到公众号」，去后台按 `Ctrl+V` 粘贴即可。

## 一、文本与段落

支持**加粗**、*斜体*、~~删除线~~、`行内代码`，以及[超链接](https://mp.weixin.qq.com)。

段落间距、字间距、行高都可以在右侧「样式」面板里调。中文排版建议字号 15–16px、行高 1.7–1.8、字间距 0.4px 左右。

不会写 LaTeX 也没关系：工具栏的「∑ 公式编辑器」可以点选符号，实时预览，选中文字还能一键包成分数或根号。

## 二、公式排版

行内公式适合嵌在句子里，比如质能方程 $E = mc^2$，或者欧拉恒等式 $e^{i\pi} + 1 = 0$。

块级公式独占一行并居中：

$$
\int_{-\infty}^{+\infty} e^{-x^2}\,\mathrm{d}x = \sqrt{\pi}
$$

多行对齐用 `aligned` 环境：

$$
\begin{aligned}
\nabla \cdot \mathbf{E} &= \frac{\rho}{\varepsilon_0} \\
\nabla \times \mathbf{B} &= \mu_0\mathbf{J} + \mu_0\varepsilon_0\frac{\partial \mathbf{E}}{\partial t} \\
\nabla \cdot \mathbf{B} &= 0
\end{aligned}
$$

分段函数用 `cases`：

$$
f(x) = \begin{cases}
\dfrac{\sin x}{x}, & x \neq 0 \\[6pt]
1, & x = 0
\end{cases}
$$

### 1. 矩阵与行列式

圆括号矩阵 `pmatrix`、方括号矩阵 `bmatrix`：

$$
\mathbf{A} = \begin{pmatrix}
a_{11} & a_{12} & \cdots & a_{1n} \\
a_{21} & a_{22} & \cdots & a_{2n} \\
\vdots & \vdots & \ddots & \vdots \\
a_{m1} & a_{m2} & \cdots & a_{mn}
\end{pmatrix},
\qquad
\mathbf{B} = \begin{bmatrix}
1 & 0 & 0 \\
0 & 1 & 0 \\
0 & 0 & 1
\end{bmatrix}
$$

行列式用 `vmatrix`：

$$
\det(\mathbf{A}) = \begin{vmatrix}
\lambda - a & -b \\
-c & \lambda - d
\end{vmatrix}
= (\lambda - a)(\lambda - d) - bc
$$

分块矩阵与增广矩阵用 `array` 加 `\hline`：

$$
\left[\begin{array}{c|c}
\mathbf{I} & \mathbf{0} \\ \hline
\mathbf{0} & \mathbf{A}^{-1}
\end{array}\right]
\begin{pmatrix} \mathbf{x}_1 \\ \mathbf{x}_2 \end{pmatrix}
= \begin{pmatrix} \mathbf{b}_1 \\ \mathbf{b}_2 \end{pmatrix}
$$

### 2. 矩阵运算与向量

矩阵乘法、向量内积、特征值方程与范数：

$$
(\mathbf{A}\mathbf{B})_{ij} = \sum_{k=1}^{n} a_{ik}b_{kj},
\qquad
\langle \mathbf{u}, \mathbf{v} \rangle = \mathbf{u}^{\mathsf{T}}\mathbf{v} = \sum_{i=1}^{n} u_i v_i
$$

$$
\mathbf{A}\mathbf{x} = \lambda \mathbf{x},
\qquad
\|\mathbf{x}\|_2 = \sqrt{\sum_{i=1}^{n} x_i^2},
\qquad
\|\mathbf{A}\|_F = \sqrt{\sum_{i}\sum_{j} |a_{ij}|^2}
$$

雅可比矩阵与梯度（长公式用 `aligned` 折行）：

$$
\mathbf{J} = \frac{\partial (f_1, \dots, f_m)}{\partial (x_1, \dots, x_n)}
= \begin{pmatrix}
\dfrac{\partial f_1}{\partial x_1} & \cdots & \dfrac{\partial f_1}{\partial x_n} \\
\vdots & \ddots & \vdots \\
\dfrac{\partial f_m}{\partial x_1} & \cdots & \dfrac{\partial f_m}{\partial x_n}
\end{pmatrix}
$$

### 3. 上下括号、编号与高亮

`underbrace` / `overbrace` 标注，`\boxed` 框出结论，`\tag` 给公式编号：

$$
\underbrace{a + a + \cdots + a}_{n\ \text{个}} = na,
\qquad
\overbrace{x_1 + x_2 + \cdots + x_n}^{\text{求和}}
$$

$$
\boxed{\sum_{n=1}^{\infty}\frac{1}{n^2} = \frac{\pi^2}{6}} \tag{2.1}
$$

$$
\lim_{n \to \infty}\left(1 + \frac{1}{n}\right)^{n} = e,
\qquad
\int_{0}^{1} x^{2}\,\mathrm{d}x = \frac{1}{3}
$$

## 三、列表

无序列表：

- 支持多级嵌套
  - 第二层
    - 第三层
- 列表项可以包含 `代码` 和 **强调**

有序列表：

1. 打开编辑器
2. 写好 Markdown
3. 复制到公众号后台
4. 群发

## 四、代码块

```javascript
// 语法高亮由 highlight.js 提供，复制时会内联为公众号可识别的样式
function debounce(fn, wait = 200) {
  let timer = null;
  return function (...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), wait);
  };
}
```

```python
def gradient_descent(w, X, y, lr=0.01, epochs=100):
    for _ in range(epochs):
        grad = X.T @ (X @ w - y) / len(y)
        w -= lr * grad
    return w
```

## 五、表格

普通表格直接写，宽度合适时会保留为原生表格：

| 能力 | 实现方式 | 备注 |
| --- | --- | --- |
| Markdown 解析 | markdown-it 14 | 本地内置，离线可用 |
| 公式渲染 | MathJax 3 | 复制时转 PNG，避免样式丢失 |
| 图片托管 | Node 本地图床 | 图片落盘 `images/` 目录 |
| 样式内联 | getComputedStyle | 逐元素写入行内样式 |

表格单元格内也支持公式（发布到知乎时会自动转为 LaTeX `\begin{array}` 公式块）：

| 浓度 $m$ ($\text{mol/kg}$) | 活度比 $m_{\text{Cl}^-}^\delta / m_{\text{Cl}^-}^\beta$ | 计算电位 ($\text{mV}$) | 备注 |
| :--- | :---: | :---: | --- |
| $10^{-4}$ | $1.00961$ | $-0.226$ | 稀溶液极限 |
| $5 \times 10^{-5}$ | $1.0392$ | $-0.914$ | 实测对比 |
| $2 \times 10^{-5}$ | $1.200$ | $-4.32$ | 偏差放大 |

列数多的宽表格，在手机上会被压成竖排文字。勾选右侧「宽表格复制时转图片」后，
复制时会自动把超宽的表格栅格化成图片，等比缩放到正文宽度，读者点开可看原图：

| 参数 | 取值范围 | 默认值 | 影响面 | 调大后的效果 | 调小后的效果 |
| --- | --- | --- | --- | --- | --- |
| 正文字号 | 13–20px | 16px | 全局段落 | 适合长辈阅读，单屏信息量下降 | 信息密度提高，长文更紧凑 |
| 行高 | 1.4–2.4 | 1.75 | 全局段落 | 呼吸感强，页面变长 | 更紧凑，适合技术文档 |
| 强调色 | 任意色值 | 跟随主题 | 标题、链接、引用 | 品牌感更强 | 更中性克制 |
| 代码字号 | 12–15px | 13px | 代码块 | 便于讲解细节 | 减少横向滚动 |

## 六、引用与分割线

> 好的排版不是为了好看，而是为了让读者把注意力留在内容上。
>
> —— 某位编辑

---

## 七、图片与图注

把图片**拖拽**到窗口任意位置，或直接在编辑区 `Ctrl+V` 粘贴截图，会自动上传到本地图床。

图注写在方括号里即可，会以浅灰色小字显示在图片下方：

![图 1　不同方案在六个测试集上的得分对比，柱高表示相对提升幅度。](images/demo-figure.png)

图注里也可以写公式（复制到公众号时会和正文公式一样转成图片）：

![图 2　归一化频率 $\tilde{\omega} = \omega/\omega_0$ 下的相对误差 $\varepsilon = |\hat{y}-y|/y$，支持电解质为 $1\,\text{M}$ KCl。](images/demo-figure.png)

图片路径支持三种写法：图床直链、相对路径（如 `images/xxx.png`，复制时会自动补全为完整地址）、
以及带 `"标题"` 的写法（标题优先作为图注）。

右侧「图床」面板可以浏览、插入、复制链接和删除已上传的图片。

## 八、发布检查清单

- [ ] 公式在预览中显示正常
- [ ] 图片已上传且能正常访问
- [ ] 点击「复制到公众号」后粘贴无样式错乱
- [ ] 手机上预览一遍再群发

## 九、公众号复制回归用例

> 这一节用来验证「复制到公众号」时几个容易翻车的地方，每条都对应一个已经修复的问题。粘到公众号后台后，按每条的「预期」核对。

### 1. 公式行尾混入不可见字符

公式行尾如果混进零宽空格（U+200B），旧版本会认为公式没闭合，一路把后面的正文吞进公式里。下面这行的结束 `$$` 后面就故意带了一个不可见字符：

$$E = mc^2$$​

**预期**：公式单独成行，紧接着的这段文字正常出现在公式下方，没有被并进公式。

### 2. 列表项以行内公式开头

- $P_0$：泄压阀上游绝对压力
- $T$：泄压瞬间气体绝对温度
- $M$：混合气平均摩尔质量
- $\sigma_\theta$：环向应力

**预期**：每行是「公式 + 冒号 + 说明」连在一起；圆点还在，冒号不会掉到下一行。

### 3. 长段落里的行内公式

**高温情况下的屈服强度$\sigma_y(T)$** 与室温材料手册中的屈服强度不能直接等同。研究表明，热失控过程中电池壳体强度会随着温度显著下降，而且压力与温度场共同控制变形和断裂。

**预期**：整段行距一致，最后一句「变形和断裂。」不会因为段落被写死高度而挤进下一段的空白里。

### 4. 段首就是行内公式

$\Delta P = P_{\rm in} - P_{\rm out}$ 是内外压差，段首即公式，后面紧跟正文。

**预期**：公式和后面的文字在同一行，不换行。

### 5. 矩阵公式不被压扁

$$
\mathbf{K} = \begin{bmatrix}
k_{11} & k_{12} \\
k_{21} & k_{22}
\end{bmatrix},
\qquad
\det(\mathbf{K}) = k_{11}k_{22} - k_{12}k_{21}
$$

**预期**：矩阵的括号完整包住所有行，行距均匀，不会被压成一行。